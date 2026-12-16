/**
 * `AdminLegalVersions` (`/admin/legal`) — AECI-1688. Source of truth:
 * `ADMIN_PANEL_SPEC.md` §5.22.
 *
 * What these tests hold in place:
 *
 *  1. **Neither question has a default**, and Publish stays off until both are answered
 *     and the summary is valid. "Needs acceptance: Yes" needs "material: Yes". Since
 *     AECI-1977 (ruling 62) only the Terms of Service and the Privacy Policy ask the material
 *     question: every agreement and policy version is material.
 *  2. **The summary is checked like the API checks it**, and its error is tied to the field.
 *  3. **Hints for one document never show on the other's card.** The expedited reason is
 *     on the Vendor Terms card only.
 *  4. **The dialog says what each answer causes**, in sentences that read right with the
 *     data in them, and cannot be closed while the request is in flight.
 *  5. **A failure shows on the card too**, as an alert. **A success moves focus** to the
 *     card heading and the card shows what was recorded.
 */

import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminLegalUpcomingEntry,
  AdminLegalVersionsResponse,
  LegalNoticeDeliveries,
  LegalVersion,
  PublishLegalVersionRequest,
} from '@aeci/shared';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';
import { AdminLegalApi } from './admin-legal-api';
import {
  AdminLegalVersions,
  humanBytes,
  noticeState,
  summaryBullets,
  summaryProblem,
} from './legal-versions';

const ADMIN = '49dd03ee-1111-4000-8000-000000000001';

const entry = (over: Partial<AdminLegalUpcomingEntry> = {}): AdminLegalUpcomingEntry => ({
  document: 'vendor_terms',
  version: '1.4',
  effective_on: '2027-01-15',
  effective_at: '2027-01-15T12:00:00.000Z',
  current_version: '1.3',
  first_version: false,
  published: null,
  notice_sends: null,
  notice_deliveries: null,
  ...over,
});

const published = (over: Partial<LegalVersion> = {}): LegalVersion => ({
  id: 'lv-1',
  document: 'vendor_terms',
  version: '1.4',
  effective_at: '2027-01-15T12:00:00.000Z',
  material: true,
  requires_acceptance: true,
  summary: ['Claims end after 90 days without a seat.', 'The notice address moves.'],
  expedited_reason: null,
  short_window_reason: null,
  pdf_key: 'legal/vendor-terms/v1.4.pdf',
  pdf_sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  pdf_bytes: 146_448,
  published_by: ADMIN,
  published_at: '2026-11-12T14:03:00.000Z',
  notice_enqueued_at: null,
  notice_vendor_count: null,
  ...over,
});

const BOTH: AdminLegalVersionsResponse = {
  publish_enabled: true,
  upcoming: [
    entry(),
    entry({
      document: 'managed_plan',
      version: '1.2',
      current_version: '1.1',
      effective_on: '2027-02-01',
      effective_at: '2027-02-01T12:00:00.000Z',
    }),
  ],
};

const settle = () => new Promise((r) => setTimeout(r));
/** Spartan closes after its 100 ms `closeDelay`. */
const closeDelay = () => new Promise((r) => setTimeout(r, 150));

interface Opts {
  data?: AdminLegalVersionsResponse;
  /** What `publish` does: resolve, throw, or wait on a promise the test controls. */
  publish?: HttpErrorResponse | Promise<void>;
  /** What `resendNotice` does (AECI-1620). */
  resend?: HttpErrorResponse | Promise<void>;
}

async function setup(opts: Opts = {}) {
  let data = structuredClone(opts.data ?? BOTH);
  const api = {
    list: vi.fn(async () => structuredClone(data)),
    publish: vi.fn(async (body: PublishLegalVersionRequest) => {
      if (opts.publish instanceof HttpErrorResponse) throw opts.publish;
      if (opts.publish) await opts.publish;
      const row = published({
        document: body.document,
        version: body.version,
        material: body.material,
        requires_acceptance: body.requires_acceptance,
        summary: body.summary,
      });
      data = {
        ...data,
        upcoming: data.upcoming.map((e) =>
          e.document === body.document ? { ...e, published: row } : e,
        ),
      };
      return { legal_version: row };
    }),
    resendNotice: vi.fn(async (id: string) => {
      if (opts.resend instanceof HttpErrorResponse) throw opts.resend;
      if (opts.resend) await opts.resend;
      let row!: LegalVersion;
      data = {
        ...data,
        upcoming: data.upcoming.map((e) => {
          if (e.published?.id !== id) return e;
          row = {
            ...e.published,
            notice_enqueued_at: '2026-11-13T09:30:00.000Z',
            notice_vendor_count: 7,
          };
          return { ...e, published: row };
        }),
      };
      return { legal_version: row };
    }),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminLegalApi, useValue: api },
    ],
  });
  const fixture = TestBed.createComponent(AdminLegalVersions);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const rerender = async () => {
    await settle();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  return { fixture, api, el, rerender };
}

const text = (node: Element | null | undefined) => node?.textContent?.replace(/\s+/g, ' ').trim();
/** A `dl` read as its terms and values, one cell after another (AECI-2128: each is its own cell). */
const pairsText = (dl: Element | null | undefined) =>
  dl ? [...dl.children].map((cell) => text(cell)).join(' ') : undefined;
const card = (el: HTMLElement, doc: string) =>
  el.querySelector<HTMLElement>(`[data-testid="legal-card"][data-document="${doc}"]`)!;
const radio = (scope: HTMLElement, doc: string, q: 'material' | 'acceptance', a: 'yes' | 'no') =>
  scope.querySelector<HTMLInputElement>(`#admin-legal-${doc}-${q}-${a}`)!;
const publishButton = (scope: HTMLElement) =>
  scope.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
const dialogEl = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const dialogButton = (label: string) =>
  [...(dialogEl()?.querySelectorAll('button') ?? [])].find((b) => text(b)?.startsWith(label))!;

async function choose(input: HTMLInputElement, rerender: () => Promise<void>) {
  input.click();
  await rerender();
}

async function type(scope: HTMLElement, doc: string, value: string, rerender: () => Promise<void>) {
  const ta = scope.querySelector<HTMLTextAreaElement>(`#admin-legal-${doc}-summary`)!;
  ta.value = value;
  ta.dispatchEvent(new Event('input'));
  ta.dispatchEvent(new Event('blur'));
  await rerender();
}

/** Fill one card's form and open the dialog. */
async function openDialog(
  ctx: Awaited<ReturnType<typeof setup>>,
  answers: { material: 'yes' | 'no'; acceptance: 'yes' | 'no'; doc?: string },
) {
  const doc = answers.doc ?? 'vendor_terms';
  const c = card(ctx.el, doc);
  // AECI-1977 (ruling 62): only the Terms of Service and the Privacy Policy ask it.
  const material = radio(c, doc, 'material', answers.material);
  if (material) await choose(material, ctx.rerender);
  // AECI-2431 (ruling 91): the Managed Plan Agreement card does not ask it.
  const acceptance = radio(c, doc, 'acceptance', answers.acceptance);
  if (acceptance) await choose(acceptance, ctx.rerender);
  await type(c, doc, 'Claims end after 90 days without a seat.', ctx.rerender);
  publishButton(c).click();
  await ctx.rerender();
  return c;
}

beforeEach(() => TestBed.resetTestingModule());
afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('aec-admin-legal-versions').forEach((n) => n.remove());
  document.querySelectorAll('.cdk-overlay-container').forEach((n) => n.replaceChildren());
});

describe('summary helpers', () => {
  it('split one bullet per non-blank line and check them like the API', () => {
    expect(summaryBullets(' a \n\n b \r\n')).toEqual(['a', 'b']);
    expect(summaryProblem([])).toBe('Write at least one line.');
    expect(summaryProblem(Array.from({ length: 11 }, (_, i) => `b${i}`))).toBe(
      'Use at most 10 lines.',
    );
    expect(summaryProblem(['ok', 'x'.repeat(301)])).toBe('Line 2 is longer than 300 characters.');
    expect(summaryProblem(['ok'])).toBeNull();
    for (const bad of ['tab\there', 'bidi \u202E', 'zero\u200Bwidth', 'sep\u2028x']) {
      expect(summaryProblem(['ok', bad])).toBe(
        'Line 2 contains a hidden or control character, such as a tab, a zero-width space or a text-direction mark. Retype the line as plain text.',
      );
    }
  });

  it('size a PDF for people', () => {
    expect(humanBytes(146_448)).toBe('143 KB');
    expect(humanBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(humanBytes(812)).toBe('812 bytes');
    expect(humanBytes(1)).toBe('1 byte');
  });
});

describe('AdminLegalVersions', () => {
  it('shows an empty state when nothing is upcoming', async () => {
    const { el } = await setup({ data: { publish_enabled: true, upcoming: [] } });
    expect(text(el)).toContain('No version is waiting to be published');
    expect(el.querySelector('[data-testid="legal-card"]')).toBeNull();
  });

  it('names all six documents in the intro, the two policies included (AECI-1992)', async () => {
    const { el } = await setup();
    const intro = text(el.querySelector('#admin-legal-heading + p'));
    for (const doc of [
      'Vendor Terms',
      'Managed Plan Agreement',
      'Listing Accuracy Policy',
      'Review Guidelines',
      'Terms of Service',
      'Privacy Policy',
    ]) {
      expect(intro).toContain(doc);
    }
    expect(intro).toContain(
      'the Listing Accuracy Policy or the Review Guidelines to every claimed company',
    );
  });

  it('starts with no answer chosen and Publish off, and asks no material question', async () => {
    const { el } = await setup();
    const c = card(el, 'vendor_terms');
    const radios = [...c.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    // AECI-1977 (ruling 62): every agreement version is material, so only acceptance is asked.
    expect(radios).toHaveLength(2);
    expect(radio(c, 'vendor_terms', 'material', 'yes')).toBeNull();
    expect(text(c.querySelector('[data-testid="legal-agreement-notice"]'))).toBe(
      'This agreement promises an email for every new version, so every version is a material change. Publishing emails every affected company before it takes effect.',
    );
    // AECI-2478: a later version's card states the 30-day rule.
    expect(text(c.querySelector('[data-testid="legal-window-notice"]'))).toBe(
      'An earlier version of the Vendor Terms was already published, so this version must take effect at least 30 days after you publish it.',
    );
    expect(radios.some((r) => r.checked)).toBe(false);
    expect(publishButton(c).disabled).toBe(true);
    expect(text(c)).toContain('Answer the question and write the summary to publish.');
    expect(text(c)).toContain('Takes effect January 15, 2027 at 12:00 UTC');
  });

  it('enables Publish only once the acceptance question is answered and the summary is valid', async () => {
    const ctx = await setup();
    const c = card(ctx.el, 'vendor_terms');
    await type(c, 'vendor_terms', 'One change.', ctx.rerender);
    expect(publishButton(c).disabled).toBe(true);
    // Acceptance Yes is open at once: the version is always material.
    expect(radio(c, 'vendor_terms', 'acceptance', 'yes').disabled).toBe(false);
    await choose(radio(c, 'vendor_terms', 'acceptance', 'no'), ctx.rerender);
    expect(publishButton(c).disabled).toBe(false);
    await type(c, 'vendor_terms', '', ctx.rerender);
    expect(publishButton(c).disabled).toBe(true);
  });

  // The Terms of Service card still asks both questions (AECI-1637).
  it('on the Terms card, allows "Needs acceptance: Yes" only on a material change, and clears it when material goes to No', async () => {
    const ctx = await setup({
      data: {
        publish_enabled: true,
        upcoming: [entry({ document: 'terms', version: '1.2', current_version: '1.1' })],
      },
    });
    const c = card(ctx.el, 'terms');
    expect(text(c)).toContain('Answer both questions and write the summary to publish.');
    expect(radio(c, 'terms', 'acceptance', 'yes').disabled).toBe(true);
    expect(text(c)).toContain('Yes is available once you answer Yes to the first question.');

    await choose(radio(c, 'terms', 'material', 'yes'), ctx.rerender);
    expect(radio(c, 'terms', 'acceptance', 'yes').disabled).toBe(false);
    await choose(radio(c, 'terms', 'acceptance', 'yes'), ctx.rerender);
    expect(radio(c, 'terms', 'acceptance', 'yes').checked).toBe(true);

    await choose(radio(c, 'terms', 'material', 'no'), ctx.rerender);
    expect(radio(c, 'terms', 'acceptance', 'yes').disabled).toBe(true);
    expect(radio(c, 'terms', 'acceptance', 'yes').checked).toBe(false);
    expect(radio(c, 'terms', 'acceptance', 'no').checked).toBe(false);
  });

  it('ties the summary error to the field', async () => {
    const ctx = await setup();
    const c = card(ctx.el, 'vendor_terms');
    await type(c, 'vendor_terms', `ok\n${'x'.repeat(301)}`, ctx.rerender);
    const ta = c.querySelector<HTMLTextAreaElement>('#admin-legal-vendor_terms-summary')!;
    const error = c.querySelector('[data-testid="legal-summary-error"]')!;
    expect(text(error)).toBe('Line 2 is longer than 300 characters.');
    expect(ta.getAttribute('aria-invalid')).toBe('true');
    expect(ta.getAttribute('aria-describedby')?.split(' ')).toContain(error.id);
    expect(text(c)).toContain('2 of 10 lines used');
  });

  it("keeps each document's hints and the expedited reason on its own card", async () => {
    const { el } = await setup();
    const vt = card(el, 'vendor_terms');
    const mp = card(el, 'managed_plan');
    expect(text(vt)).toContain('liability, indemnity, disputes or the content license');
    expect(text(vt)).not.toContain('pay monthly');
    expect(text(mp)).toContain('Customers who pay monthly must accept it in the portal');
    expect(text(mp)).not.toContain('indemnity');
    expect(vt.querySelector('aec-select')).not.toBeNull();
    expect(mp.querySelector('aec-select')).toBeNull();
    expect(text(mp)).not.toContain('Expedited reason');
  });

  it('says what material and acceptance mean for the Vendor Terms, in sentences that read right', async () => {
    const ctx = await setup();
    await openDialog(ctx, { material: 'yes', acceptance: 'yes' });
    const d = dialogEl()!;
    expect(text(d.querySelector('h2'))).toBe('Publish version 1.4 of the Vendor Terms?');
    expect(text(d)).toContain(
      'This records version 1.4, which takes effect on January 15, 2027 at 12:00 UTC, with your summary and the stored PDF.',
    );
    expect(text(d.querySelector('[data-testid="legal-dialog-material"]'))).toBe(
      'Every version of this agreement is a material change. Publishing emails every affected company your summary, a link to this version and its PDF.',
    );
    expect(text(d.querySelector('[data-testid="legal-dialog-acceptance"]'))).toBe(
      'You said it needs acceptance. An owner of each company will have to accept version 1.4 before it applies to that company.',
    );
    expect(text(d)).toContain('A publish cannot be undone.');
    expect(text(d)).not.toMatch(/\b1 bullets\b|goes to The/);
  });

  it('opens the publish confirmation as an alert dialog with focus on its title (AECI-1861)', async () => {
    const ctx = await setup();
    await openDialog(ctx, { material: 'yes', acceptance: 'yes' });
    await settle();
    expectTitleFirstDialog('Publish version 1.4 of the Vendor Terms?');
  });

  it('says what "not material, no acceptance" means on the Terms card', async () => {
    const ctx = await setup({
      data: {
        publish_enabled: true,
        upcoming: [entry({ document: 'terms', version: '1.2', current_version: '1.1' })],
      },
    });
    await openDialog(ctx, { material: 'no', acceptance: 'no', doc: 'terms' });
    const d = dialogEl()!;
    expect(text(d.querySelector('[data-testid="legal-dialog-material"]'))).toBe(
      'You said this is not a material change. No one will be emailed about it.',
    );
    expect(text(d.querySelector('[data-testid="legal-dialog-acceptance"]'))).toBe(
      'You said it does not need acceptance, so no one will be asked to accept it.',
    );
  });

  // AECI-2431 (ruling 91): every Managed Plan Agreement version needs acceptance, so the card
  // asks no question at all and the publish always sends the flag.
  it('asks no question on the Managed Plan Agreement card and always publishes it as needing acceptance', async () => {
    const ctx = await setup();
    const c = card(ctx.el, 'managed_plan');
    expect(c.querySelector('input[type="radio"]')).toBeNull();
    expect(c.querySelector('[data-testid="legal-acceptance-question"]')).toBeNull();
    expect(text(c)).not.toContain('Does it need acceptance?');
    expect(text(c.querySelector('[data-testid="legal-acceptance-notice"]'))).toBe(
      'Every version of this agreement needs acceptance. Customers who pay monthly must accept it in the portal before it applies to them. Until an owner seat accepts, their subscriptions renew on the version they are on.',
    );
    expect(publishButton(c).disabled).toBe(true);
    expect(text(c)).toContain('Write the summary to publish.');
    await type(c, 'managed_plan', 'Monthly renewals now bill on the 1st.', ctx.rerender);
    expect(publishButton(c).disabled).toBe(false);
    publishButton(c).click();
    await ctx.rerender();
    const d = dialogEl()!;
    expect(text(d.querySelector('h2'))).toBe('Publish version 1.2 of the Managed Plan Agreement?');
    expect(text(d.querySelector('[data-testid="legal-dialog-acceptance"]'))).toBe(
      'Every version of this agreement needs acceptance. Customers who pay monthly will have to accept version 1.2 in the portal before it applies to them.',
    );
    expect(text(d)).not.toContain('You said it');
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(ctx.api.publish).toHaveBeenCalledWith({
      document: 'managed_plan',
      version: '1.2',
      material: true,
      requires_acceptance: true,
      summary: ['Monthly renewals now bill on the 1st.'],
    });
  });

  it('keeps the acceptance question on the Vendor Terms card', async () => {
    const { el } = await setup();
    const vt = card(el, 'vendor_terms');
    expect(vt.querySelector('[data-testid="legal-acceptance-question"]')).not.toBeNull();
    expect(vt.querySelector('[data-testid="legal-acceptance-notice"]')).toBeNull();
  });

  it('cannot be closed while the publish is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = await setup({ publish: gate });
    await openDialog(ctx, { material: 'yes', acceptance: 'no' });
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(text(dialogEl())).toContain('Publishing…');

    expect(dialogButton('Cancel').disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    dialogEl()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
    await closeDelay();
    await ctx.rerender();
    expect(dialogEl()).not.toBeNull();

    release();
    await ctx.rerender();
    await closeDelay();
    await ctx.rerender();
    expect(dialogEl()).toBeNull();
  });

  it('shows a failure in the dialog and on the card, as an alert', async () => {
    const ctx = await setup({
      publish: new HttpErrorResponse({
        status: 409,
        error: { error: { code: 'LEGAL_PDF_MISSING', message: 'x' } },
      }),
    });
    const c = await openDialog(ctx, { material: 'yes', acceptance: 'no' });
    dialogButton('Publish version').click();
    await ctx.rerender();
    await ctx.rerender();
    const expected =
      'No valid PDF is stored for this version. Run the legal PDF workflow for it, then publish again.';
    expect(text(dialogEl()!.querySelector('[data-testid="legal-dialog-error"]'))).toBe(expected);
    const cardError = card(ctx.el, 'vendor_terms').querySelector(
      '[data-testid="legal-card-error"]',
    );
    expect(c).toBeTruthy();
    expect(text(cardError)).toBe(expected);
    expect(cardError?.getAttribute('role')).toBe('alert');
  });

  it.each([
    [
      'passed',
      "This version's effective date has already passed. Move the effective date in the repository and deploy again. An expedited reason does not help.",
    ],
    [
      'too_soon',
      "This version takes effect less than 30 days from now, and it is not the document's first version. Move its effective date, or for the Vendor Terms or a policy they include give an expedited reason.",
    ],
  ])('gives the window advice for reason %s', async (reason, expected) => {
    const ctx = await setup({
      publish: new HttpErrorResponse({
        status: 422,
        error: { error: { code: 'LEGAL_NOTICE_WINDOW', message: 'x', details: { reason } } },
      }),
    });
    await openDialog(ctx, { material: 'yes', acceptance: 'no' });
    dialogButton('Publish version').click();
    await ctx.rerender();
    await ctx.rerender();
    expect(text(dialogEl()!.querySelector('[data-testid="legal-dialog-error"]'))).toBe(expected);
    expect(
      text(card(ctx.el, 'vendor_terms').querySelector('[data-testid="legal-card-error"]')),
    ).toBe(expected);
  });

  it('publishes the answers, then moves focus to the card heading and shows the record', async () => {
    const ctx = await setup();
    await openDialog(ctx, { material: 'yes', acceptance: 'yes' });
    dialogButton('Publish version').click();
    await ctx.rerender();
    await closeDelay();
    await ctx.rerender();
    await ctx.rerender();

    expect(ctx.api.publish).toHaveBeenCalledWith({
      document: 'vendor_terms',
      version: '1.4',
      material: true,
      requires_acceptance: true,
      summary: ['Claims end after 90 days without a seat.'],
      expedited_reason: null,
    });
    expect(dialogEl()).toBeNull();
    const c = card(ctx.el, 'vendor_terms');
    expect(document.activeElement?.id).toBe('admin-legal-vendor_terms-heading');
    expect(pairsText(c.querySelector('dl'))).toContain(
      'Published November 12, 2026 at 14:03 UTC by admin 49dd03ee',
    );
    expect(text(c.querySelector('[data-testid="legal-pdf"]'))).toBe(
      'legal/vendor-terms/v1.4.pdf, 143 KB, SHA-256 9f86d081884c',
    );
    expect(pairsText(c.querySelector('dl'))).toContain('Material change Yes');
    expect(pairsText(c.querySelector('dl'))).toContain('Needs acceptance Yes');
    expect(c.querySelector('form')).toBeNull();
    expect(text(ctx.el.querySelector('[role="status"]'))).toBe(
      'Version 1.4 of the Vendor Terms is published.',
    );
  });

  it('leaves out the expedited reason on a Managed plan publish', async () => {
    const ctx = await setup();
    await openDialog(ctx, { material: 'no', acceptance: 'no', doc: 'managed_plan' });
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(ctx.api.publish.mock.calls[0]?.[0]).not.toHaveProperty('expedited_reason');
  });

  it('keeps Publish off and says why when the tier has publishing turned off', async () => {
    const ctx = await setup({ data: { ...BOTH, publish_enabled: false } });
    const c = card(ctx.el, 'vendor_terms');
    await choose(radio(c, 'vendor_terms', 'acceptance', 'no'), ctx.rerender);
    await type(c, 'vendor_terms', 'One change.', ctx.rerender);
    expect(publishButton(c).disabled).toBe(true);
    expect(text(c)).toContain('Publishing is turned off on this tier.');
    expect(text(ctx.el.querySelector('[data-testid="legal-publish-off"]'))).toContain(
      'Publishing is turned off on this tier',
    );
  });
});

describe('noticeState (AECI-1620)', () => {
  it('reads the two outcome columns', () => {
    expect(noticeState(published({ material: false }))).toBe('none');
    expect(noticeState(published())).toBe('unrecorded');
    expect(noticeState(published({ notice_vendor_count: 3 }))).toBe('incomplete');
    expect(
      noticeState(
        published({ notice_enqueued_at: '2026-11-12T14:03:05.000Z', notice_vendor_count: 3 }),
      ),
    ).toBe('queued');
  });
});

describe('AdminLegalVersions: the change notice (AECI-1620)', () => {
  const COUNTS = { sent: 12, failed: 2, unknown: 0, suppressed: 3, skipped: 0 };
  /** A published row far in the future, so the re-send stays open whatever today is. */
  const future = (over: Partial<LegalVersion> = {}) =>
    published({ effective_at: '2099-01-15T12:00:00.000Z', ...over });
  const DELIVERIES: LegalNoticeDeliveries = {
    total: 9,
    delivered: 5,
    pending: 1,
    not_reached: 3,
    not_reached_companies: [
      {
        vendor_id: 'v-a',
        name: 'Acme Build',
        slug: 'acme',
        status: 'dropped',
        reason: 'pdf_refused',
      },
      { vendor_id: 'v-b', name: 'Beam Co', slug: 'beam', status: 'no_recipients', reason: null },
      { vendor_id: 'v-c', name: null, slug: null, status: 'expired', reason: 'in_effect' },
    ],
    delivered_to_check: 2,
    delivered_to_check_companies: [
      { vendor_id: 'v-d', name: 'Dome Ltd', slug: 'dome', reason: 'outcome_unknown' },
      { vendor_id: 'v-e', name: 'Eave Inc', slug: 'eave', reason: 'held_by_tier' },
    ],
    stale_companies: [
      {
        vendor_id: 'v-f',
        name: 'Frame Co',
        slug: 'frame',
        queued_since: '2026-11-12T10:00:00.000Z',
      },
    ],
  };
  const withRow = (
    row: LegalVersion,
    over: Partial<AdminLegalVersionsResponse> = {},
    deliveries: LegalNoticeDeliveries | null = DELIVERIES,
  ) => ({
    publish_enabled: true,
    upcoming: [entry({ published: row, notice_sends: COUNTS, notice_deliveries: deliveries })],
    ...over,
  });

  it('shows the companies queued, delivered, not yet delivered and not reached, with the list', async () => {
    const ctx = await setup({
      data: withRow(
        future({ notice_enqueued_at: '2026-11-12T14:03:05.000Z', notice_vendor_count: 9 }),
      ),
    });
    const n = notice(ctx.el);
    expect(pairsText(n.querySelector('[data-testid="legal-notice-companies"]'))).toBe(
      'Companies queued 9 Delivered 5 Not yet delivered 1 Not reached 3',
    );
    const items = [...n.querySelectorAll('[data-testid="legal-notice-not-reached"] li')].map(text);
    expect(items).toEqual([
      'Acme Build: The stored PDF did not match the published copy.',
      'Beam Co: No seat or billing email to send to.',
      'v-c: Still waiting when the version took effect, so it was not sent.',
    ]);
    expect([...n.querySelectorAll('[data-testid="legal-notice-stale"] li')].map(text)).toEqual([
      'Frame Co: Queued for more than two hours. Send the notice again.',
    ]);
    expect(text(n)).toContain('Delivered, with an address to check');
    expect([...n.querySelectorAll('[data-testid="legal-notice-check"] li')].map(text)).toEqual([
      'Dome Ltd: The email service did not confirm one of its addresses, so that email may not have arrived.',
      "Eave Inc: One of its addresses was held by this tier's email rules and got nothing.",
    ]);
  });

  it('says how many of a long not-reached list it shows', async () => {
    const ctx = await setup({
      data: withRow(future({ notice_vendor_count: 9 }), {}, { ...DELIVERIES, not_reached: 250 }),
    });
    expect(text(notice(ctx.el))).toContain('The first 3 of 250 are listed.');
  });
  const notice = (el: HTMLElement) =>
    card(el, 'vendor_terms').querySelector<HTMLElement>('[data-testid="legal-notice"]')!;
  const resendButton = (el: HTMLElement) =>
    card(el, 'vendor_terms').querySelector<HTMLButtonElement>(
      '[data-testid="legal-notice-resend"]',
    )!;

  it('shows a queued notice with its time, company count and send counts', async () => {
    const ctx = await setup({
      data: withRow(
        future({ notice_enqueued_at: '2026-11-12T14:03:05.000Z', notice_vendor_count: 1 }),
      ),
    });
    const n = notice(ctx.el);
    expect(n.getAttribute('data-state')).toBe('queued');
    expect(text(n)).toContain('The last send queued 1 company on November 12, 2026 at 14:03 UTC.');
    expect(text(n.querySelector('[data-testid="legal-notice-counts"]'))).toBe(
      "Addresses sent: 12. Addresses failing: 2. Addresses held by this tier's email rules: 3.",
    );
    expect(resendButton(ctx.el).disabled).toBe(false);
  });

  it('says plainly when the fan-out did not finish', async () => {
    const ctx = await setup({ data: withRow(future({ notice_vendor_count: 100 })) });
    expect(text(notice(ctx.el).querySelector('[data-testid="legal-notice-incomplete"]'))).toBe(
      'The notice did not finish queuing. It stopped after queuing 100 companies. Send it again to reach the rest.',
    );
  });

  it('says the notice was not completed once the version is in effect, and offers no re-send', async () => {
    const ctx = await setup({
      data: withRow(future({ effective_at: '2020-01-01T12:00:00.000Z', notice_vendor_count: 5 })),
    });
    expect(text(notice(ctx.el).querySelector('[data-testid="legal-notice-incomplete"]'))).toBe(
      'The notice was not completed before this version took effect. Some companies may not have been notified. The counts below show what was sent.',
    );
    expect(resendButton(ctx.el).disabled).toBe(true);
  });

  it('has no notice block actions on a non-material version', async () => {
    const ctx = await setup({
      data: withRow(future({ material: false, requires_acceptance: false })),
    });
    expect(text(notice(ctx.el))).toContain('Not a material change, so no notice is sent.');
    expect(resendButton(ctx.el)).toBeNull();
  });

  it('turns the button off, and says why, when sending is off on the tier', async () => {
    const ctx = await setup({ data: withRow(future(), { publish_enabled: false }) });
    expect(resendButton(ctx.el).disabled).toBe(true);
    expect(text(notice(ctx.el))).toContain('Sending is turned off on this tier.');
  });

  it('turns the button off once the version has taken effect', async () => {
    const ctx = await setup({
      data: withRow(future({ effective_at: '2020-01-01T12:00:00.000Z' })),
    });
    expect(resendButton(ctx.el).disabled).toBe(true);
    expect(text(notice(ctx.el))).toContain(
      'This version has taken effect, so its notice cannot be sent again.',
    );
  });

  it('confirms, cannot close mid-request, then re-sends and moves focus to the heading', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = await setup({ data: withRow(future({ notice_vendor_count: 4 })), resend: gate });
    resendButton(ctx.el).click();
    await ctx.rerender();
    const d = dialogEl()!;
    expect(text(d.querySelector('h2'))).toBe(
      'Send the notice for version 1.4 of the Vendor Terms again?',
    );
    expect(text(d.querySelector('[data-testid="legal-resend-dialog"]'))).toContain(
      'An address that already got this notice for a company is not emailed again.',
    );

    // Ruled on PR #1495: a re-send takes nothing from anyone, so it confirms with the
    // primary button, not danger.
    const confirm = dialogButton('Send the notice again');
    expect(confirm.className).toContain('bg-(--accent-primary)');
    expect(confirm.className).not.toContain('bg-(--status-error)');
    confirm.click();
    await ctx.rerender();
    expect(text(dialogEl())).toContain('Queuing…');
    expect(dialogButton('Cancel').disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await closeDelay();
    await ctx.rerender();
    expect(dialogEl()).not.toBeNull();

    release();
    await ctx.rerender();
    await closeDelay();
    await ctx.rerender();
    await ctx.rerender();
    expect(ctx.api.resendNotice).toHaveBeenCalledWith('lv-1');
    expect(dialogEl()).toBeNull();
    expect(document.activeElement?.id).toBe('admin-legal-vendor_terms-heading');
    expect(text(notice(ctx.el))).toContain('The last send queued 7 companies on November 13, 2026');
    expect(text(ctx.el.querySelector('[role="status"]'))).toBe(
      'The notice for version 1.4 of the Vendor Terms is queued again.',
    );
  });

  it('shows an enqueue failure in the dialog and on the card, and reloads', async () => {
    const ctx = await setup({
      data: withRow(future({ notice_vendor_count: 4 })),
      resend: new HttpErrorResponse({
        status: 503,
        error: { error: { code: 'LEGAL_NOTICE_ENQUEUE_FAILED', message: 'x' } },
      }),
    });
    resendButton(ctx.el).click();
    await ctx.rerender();
    dialogButton('Send the notice again').click();
    await ctx.rerender();
    await ctx.rerender();
    const expected =
      'The notice was not queued for everyone. The card shows how far it got. Send it again.';
    expect(text(dialogEl()!.querySelector('[data-testid="legal-dialog-error"]'))).toBe(expected);
    const cardError = card(ctx.el, 'vendor_terms').querySelector(
      '[data-testid="legal-card-error"]',
    );
    expect(text(cardError)).toBe(expected);
    expect(cardError?.getAttribute('role')).toBe('alert');
    expect(ctx.api.list).toHaveBeenCalledTimes(2);
  });
});

// AECI-1689 review: a row published with one date while the upcoming entry now names
// another never takes effect anywhere. The card says so in plain words.
describe('AdminLegalVersions: a date moved after the publish (AECI-1689)', () => {
  it('shows the alert with both dates', async () => {
    const { el } = await setup({
      data: {
        publish_enabled: true,
        upcoming: [
          entry({
            effective_on: '2027-04-15',
            effective_at: '2027-04-15T12:00:00.000Z',
            published: published({ effective_at: '2027-03-31T12:00:00.000Z' }),
          }),
        ],
      },
    });
    const alert = card(el, 'vendor_terms').querySelector('[data-testid="legal-card-date-moved"]');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(text(alert)).toBe(
      'This version was published with March 31, 2027 but the upcoming entry now says April 15, 2027. It will not take effect. Move the entry back, or contact engineering.',
    );
  });

  it('shows nothing when the dates agree, or before a publish', async () => {
    const { el } = await setup({
      data: {
        publish_enabled: true,
        upcoming: [
          entry({ published: published() }),
          entry({ document: 'managed_plan', version: '1.2' }),
        ],
      },
    });
    expect(el.querySelector('[data-testid="legal-card-date-moved"]')).toBeNull();
  });
});

// AECI-1637: the Terms of Service and Privacy Policy publish here too. Their notices go to
// accounts, and the Privacy Policy has no acceptance question (the API refuses it).
describe('AdminLegalVersions: the reader documents (AECI-1637)', () => {
  const READER: AdminLegalVersionsResponse = {
    publish_enabled: true,
    upcoming: [
      entry({ document: 'terms', version: '1.2', current_version: '1.1' }),
      entry({ document: 'privacy', version: '1.2', current_version: '1.1' }),
    ],
  };

  it('renders a card for each, with the acceptance question on Terms only', async () => {
    const ctx = await setup({ data: READER });
    const terms = card(ctx.el, 'terms');
    const privacy = card(ctx.el, 'privacy');
    expect(text(terms.querySelector('h3'))).toBe('Terms of Service version 1.2');
    expect(text(privacy.querySelector('h3'))).toBe('Privacy Policy version 1.2');
    expect(terms.querySelector('[data-testid="legal-acceptance-question"]')).not.toBeNull();
    expect(text(terms)).toContain('Answer Yes when the change reduces a reader');
    expect(privacy.querySelector('[data-testid="legal-acceptance-question"]')).toBeNull();
    expect(text(privacy)).toContain('every account holder');
    expect(text(privacy)).not.toContain('affected company');
  });

  it('publishes the Privacy Policy on one answer, never asking for acceptance', async () => {
    const ctx = await setup({ data: READER });
    const c = card(ctx.el, 'privacy');
    expect(publishButton(c).disabled).toBe(true);
    expect(text(c)).toContain('Answer the question and write the summary to publish.');
    await choose(radio(c, 'privacy', 'material', 'yes'), ctx.rerender);
    await type(c, 'privacy', 'We keep visit records for 60 days.', ctx.rerender);
    expect(publishButton(c).disabled).toBe(false);
    publishButton(c).click();
    await ctx.rerender();
    const d = dialogEl()!;
    expect(text(d.querySelector('[data-testid="legal-dialog-material"]'))).toBe(
      'You said this is a material change. Publishing emails every account holder your summary, a link to this version and its PDF.',
    );
    expect(d.querySelector('[data-testid="legal-dialog-acceptance"]')).toBeNull();
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(ctx.api.publish).toHaveBeenCalledWith(
      expect.objectContaining({ document: 'privacy', material: true, requires_acceptance: false }),
    );
    expect(ctx.api.publish.mock.calls[0]![0]).not.toHaveProperty('expedited_reason');
  });

  it('says what acceptance means for the Terms of Service', async () => {
    const ctx = await setup({ data: READER });
    await openDialog(ctx, { material: 'yes', acceptance: 'yes', doc: 'terms' });
    expect(text(dialogEl()!.querySelector('[data-testid="legal-dialog-acceptance"]'))).toBe(
      'You said it needs acceptance. Version 1.2 will apply to each account holder only from their next sign-in.',
    );
  });

  it('counts accounts, not companies, on a published reader notice', async () => {
    const row = published({
      document: 'terms',
      version: '1.2',
      effective_at: '2099-01-15T12:00:00.000Z',
      notice_enqueued_at: '2026-11-13T09:00:00.000Z',
      notice_vendor_count: 40,
    });
    const deliveries: LegalNoticeDeliveries = {
      total: 40,
      delivered: 38,
      pending: 0,
      not_reached: 2,
      not_reached_companies: [
        {
          vendor_id: '7a1b2c3d-0000-4000-8000-000000000001',
          name: null,
          slug: null,
          status: 'no_recipients',
          reason: null,
        },
      ],
      delivered_to_check: 0,
      delivered_to_check_companies: [],
      stale_companies: [],
    };
    const ctx = await setup({
      data: {
        publish_enabled: true,
        upcoming: [
          entry({
            document: 'terms',
            version: '1.2',
            published: row,
            notice_sends: { sent: 38, failed: 0, unknown: 0, suppressed: 0, skipped: 0 },
            notice_deliveries: deliveries,
          }),
        ],
      },
    });
    const c = card(ctx.el, 'terms');
    expect(text(c)).toContain('The last send queued 40 accounts on');
    expect(pairsText(c.querySelector('[data-testid="legal-notice-companies"]'))).toBe(
      'Accounts queued 40 Delivered 38 Not yet delivered 0 Not reached 2',
    );
    expect(text(c)).toContain('Accounts not reached');
    expect(
      [...c.querySelectorAll('[data-testid="legal-notice-not-reached"] li')].map(text),
    ).toEqual(['Account 7a1b2c3d: The account has no email address to send to.']);
    expect(text(c)).not.toMatch(/compan/i);
  });
});

// AECI-1969 (counsel Q68, ruling 54): the two policies the Vendor Terms incorporate publish
// here too. Every version is material and emailed to every claimed company, and no one is
// asked to accept it.
describe('AdminLegalVersions: the two policies (AECI-1969)', () => {
  const POLICIES: AdminLegalVersionsResponse = {
    publish_enabled: true,
    upcoming: [
      entry({ document: 'listing_accuracy', version: '1.1', current_version: '1.0' }),
      entry({ document: 'review_guidelines', version: '1.1', current_version: '1.0' }),
    ],
  };

  it('renders a card for each with no material or acceptance question', async () => {
    const ctx = await setup({ data: POLICIES });
    const la = card(ctx.el, 'listing_accuracy');
    const rg = card(ctx.el, 'review_guidelines');
    expect(text(la.querySelector('h3'))).toBe('Listing Accuracy Policy version 1.1');
    expect(text(rg.querySelector('h3'))).toBe('Review Guidelines version 1.1');
    for (const [c, doc] of [
      [la, 'listing_accuracy'],
      [rg, 'review_guidelines'],
    ] as const) {
      expect(radio(c, doc, 'material', 'yes')).toBeNull();
      expect(c.querySelector('[data-testid="legal-acceptance-question"]')).toBeNull();
      expect(text(c.querySelector('[data-testid="legal-policy-notice"]'))).toBe(
        'The Vendor Terms include this policy, so every version is a material change. Publishing emails every claimed company before it takes effect. A company the email does not reach stays on the version it accepted.',
      );
      expect(c.querySelector(`#admin-legal-${doc}-expedited-hint`)).not.toBeNull();
    }
  });

  it('publishes on the summary alone, as material, never asking for acceptance', async () => {
    const ctx = await setup({ data: POLICIES });
    const c = card(ctx.el, 'review_guidelines');
    expect(publishButton(c).disabled).toBe(true);
    expect(text(c)).toContain('Write the summary to publish.');
    await type(c, 'review_guidelines', 'A response may link a help page.', ctx.rerender);
    expect(publishButton(c).disabled).toBe(false);
    publishButton(c).click();
    await ctx.rerender();
    const d = dialogEl()!;
    expect(text(d.querySelector('[data-testid="legal-dialog-material"]'))).toBe(
      'Every policy version is a material change. Publishing emails every claimed company your summary, a link to this version and its PDF. A company the email does not reach stays on the version it accepted.',
    );
    expect(d.querySelector('[data-testid="legal-dialog-acceptance"]')).toBeNull();
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(ctx.api.publish).toHaveBeenCalledWith({
      document: 'review_guidelines',
      version: '1.1',
      material: true,
      requires_acceptance: false,
      summary: ['A response may link a help page.'],
      expedited_reason: null,
    });
  });
});

describe('AdminLegalVersions on the console recipe (AECI-2128)', () => {
  it('shows the card state as a dense console chip: not published waits, published is positive', async () => {
    const ctx = await setup({
      data: { ...BOTH, upcoming: [entry({ published: published() }), BOTH.upcoming[1]!] },
    });
    const done = card(ctx.el, 'vendor_terms').querySelector('.aec-chip');
    expect(done?.getAttribute('data-density')).toBe('dense');
    expect(done?.getAttribute('data-tone')).toBe('positive');
    expect(text(done)).toBe('Published');
    const open = card(ctx.el, 'managed_plan').querySelector('.aec-chip');
    expect(open?.getAttribute('data-tone')).toBe('waiting');
    expect(text(open)).toBe('Not published');
  });

  it('the card opener is secondary and the publish confirm is danger, with a ghost Cancel', async () => {
    const ctx = await setup();
    expect(publishButton(card(ctx.el, 'vendor_terms')).className).toContain('aec-btn-secondary');
    await openDialog(ctx, { material: 'yes', acceptance: 'no' });
    expect(dialogButton('Publish version').className).toContain('bg-(--status-error)');
    expect(dialogButton('Cancel').className).toContain('bg-transparent');
  });
});

describe("AdminLegalVersions: a document's first version (AECI-2478)", () => {
  const FIRST: AdminLegalVersionsResponse = {
    publish_enabled: true,
    upcoming: [entry({ first_version: true })],
  };

  it('says a first version needs only a future date, and does not offer an expedited reason', async () => {
    const { el } = await setup({ data: FIRST });
    const c = card(el, 'vendor_terms');
    expect(text(c.querySelector('[data-testid="legal-window-notice"]'))).toBe(
      'This is the first version of the Vendor Terms to be published. It only needs an effective date in the future, so it may take effect sooner than 30 days after you publish it. Every later version needs at least 30 days.',
    );
    expect(c.querySelector('#admin-legal-expedited-hint')).toBeNull();
  });

  it('still offers the expedited reason on a later Vendor Terms version', async () => {
    const { el } = await setup();
    expect(card(el, 'vendor_terms').querySelector('#admin-legal-expedited-hint')).not.toBeNull();
  });

  it('publishes a first version with no expedited reason and says why in the dialog', async () => {
    const ctx = await setup({ data: FIRST });
    await openDialog(ctx, { material: 'yes', acceptance: 'yes' });
    expect(text(dialogEl()?.querySelector('[data-testid="legal-dialog-first"]'))).toBe(
      "This is the first version of the Vendor Terms to be published, so it does not need 30 days' notice. It is never recorded as expedited.",
    );
    expect(text(dialogEl())).not.toContain('You gave an expedited reason');
    dialogButton('Publish version').click();
    await ctx.rerender();
    expect(ctx.api.publish.mock.calls[0]?.[0]).not.toHaveProperty('expedited_reason');
  });

  it('shows why a published first version took effect inside 30 days, never as expedited', async () => {
    const { el } = await setup({
      data: {
        publish_enabled: true,
        upcoming: [
          entry({
            first_version: true,
            published: published({ short_window_reason: 'first_version' }),
          }),
        ],
      },
    });
    const pairs = pairsText(card(el, 'vendor_terms').querySelector('dl'));
    expect(pairs).toContain('Less than 30 days because It is the first version of this document');
    expect(pairs).not.toContain('Expedited');
  });
});
