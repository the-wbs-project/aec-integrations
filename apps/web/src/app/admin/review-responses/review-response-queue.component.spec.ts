/**
 * AECI-1177 — `ReviewResponseQueue` logic and structural a11y.
 *
 * Asserts the load and the status tabs, how a card renders (product link, the
 * review in full, the reply, the vendor and author, the two warnings), which
 * buttons each status carries, the required reason on reject and remove, the
 * final confirm before a remove sends anything, the pessimistic decision calls
 * with their badge decrement, and the 409 reload. Since AECI-2549 Reject and
 * Remove open the queue's one `AdminFormDialog`, which renders into the CDK
 * overlay on `document.body`, so the form helpers take the dialog as root.
 * Harness mirrors `contest-queue.component.spec.ts`.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminReviewResponse,
  DecideReviewResponseInput,
  ListAdminReviewResponsesResponse,
} from '@aeci/shared';

import { expectLoadFailurePanel } from '../console/load-failure.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminReviewResponsesApi } from './admin-review-responses-api';
import { ReviewResponseQueue } from './review-response-queue';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeReply(over: Partial<AdminReviewResponse> & { id: string }): AdminReviewResponse {
  return {
    status: 'pending',
    body: 'Thanks for the review. The sync bug was fixed in 2026.3.',
    rejection_reason: null,
    vendor: { id: uuid(1), slug: 'autodesk', name: 'Autodesk' },
    vendor_owns_product: true,
    author_email: 'seat@autodesk.example',
    product: { id: uuid(10), slug: 'dynamo-for-revit', name: 'Dynamo for Revit', logo_url: null },
    review: {
      id: uuid(30),
      status: 'approved',
      title: 'Powerful but the sync drops rows',
      body: 'We lost rows on every large sync.',
      rating_overall: 3,
      rating_onboarding: 2,
      created_at: '2026-08-01T00:00:00.000Z',
    },
    moderated_at: null,
    published_at: null,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

interface ApiMock {
  listReplies: ReturnType<typeof vi.fn>;
  decide: ReturnType<typeof vi.fn>;
}

function makeApiMock(rows: AdminReviewResponse[], total = rows.length): ApiMock {
  const page: ListAdminReviewResponsesResponse = { data: rows, page: 1, perPage: 100, total };
  return {
    listReplies: vi.fn(async () => structuredClone(page)),
    decide: vi.fn(async (id: string, input: DecideReviewResponseInput) =>
      makeReply({
        id,
        status:
          input.decision === 'approve'
            ? 'published'
            : input.decision === 'reject'
              ? 'rejected'
              : 'removed',
      }),
    ),
  };
}

function apiError(status: number, code: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function setup(api: ApiMock, seed: number | null = 3, url = '/') {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminReviewResponsesApi, useValue: api },
    ],
  });
  if (url !== '/') await TestBed.inject(Router).navigateByUrl(url);
  const store = TestBed.inject(AdminSummaryStore);
  if (seed !== null) store.seed({ reviewResponses: seed });
  const fixture = TestBed.createComponent(ReviewResponseQueue);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, store, el: fixture.nativeElement as HTMLElement };
}

async function flush(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
  }
  fixture.detectChanges();
}

/** The queue's one decision dialog, in the CDK overlay (AECI-2549). */
const dialog = () => document.querySelector<HTMLElement>('[data-testid="reply-decision-dialog"]');

/** Click a row's opener (focused first, as a pointer does) and return the dialog. */
async function openDialog(
  fixture: { detectChanges(): void; whenStable(): Promise<unknown> },
  root: HTMLElement,
  text: string,
): Promise<HTMLElement> {
  const opener = buttonByText(root, text);
  opener.focus();
  opener.click();
  await flush(fixture);
  return dialog()!;
}

/** BrnDialog closes after its 100ms close delay. */
async function afterClose(fixture: {
  detectChanges(): void;
  whenStable(): Promise<unknown>;
}): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 150));
  await flush(fixture);
}

/** A decide call that waits until the test settles it. */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')]
    .filter((b) => !b.closest('form[hidden]'))
    .find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`No button "${text}"`);
  return btn as HTMLButtonElement;
}

function hasButton(root: HTMLElement, text: string): boolean {
  return [...root.querySelectorAll('button')]
    .filter((b) => !b.closest('form[hidden]'))
    .some((b) => b.textContent?.trim() === text);
}

function typeReason(fixture: { detectChanges(): void }, root: HTMLElement, text: string): void {
  const textarea = root.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement;
  textarea.value = text;
  textarea.dispatchEvent(new Event('input'));
  fixture.detectChanges();
}

function submitForm(root: HTMLElement): void {
  (root.querySelector('form:not([hidden])') as HTMLFormElement).dispatchEvent(
    new Event('submit', { cancelable: true }),
  );
}

describe('ReviewResponseQueue', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  it('loads the pending tab by default and renders a card in full', async () => {
    const { el, api } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    expect(api.listReplies).toHaveBeenCalledWith({ status: 'pending', page: 1, perPage: 100 });

    // AECI-2102: a summary row and its detail row, tied by the disclosure.
    const row = el.querySelector('[data-testid="reply-row"]') as HTMLElement;
    const card = el.querySelector('[data-testid="reply-detail"]') as HTMLElement;
    const disclosure = row.querySelector('button[aria-controls]') as HTMLButtonElement;
    expect(disclosure.getAttribute('aria-controls')).toBe(card.id);
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(disclosure.textContent?.trim()).toBe('Reply from Autodesk on Dynamo for Revit');
    expect(card.hidden).toBe(true);
    expect([...el.querySelectorAll('thead th')].map((th) => th.textContent?.trim())).toEqual([
      'Details',
      'Product',
      'Vendor',
      'Written by',
      'Last changed',
      'Status',
    ]);
    expect(card.querySelector('td')?.getAttribute('colspan')).toBe('6');
    expect(row.textContent).toContain('seat@autodesk.example');
    expect(row.querySelector('.aec-chip')?.getAttribute('data-tone')).toBe('waiting');

    const heading = card.querySelector('h3')!;
    const link = heading.querySelector('a');
    expect(link?.textContent?.trim()).toBe('Dynamo for Revit');
    expect(link?.getAttribute('href')).toBe('/products/dynamo-for-revit');
    expect(heading.textContent).toContain('Autodesk');

    expect(card.textContent).toContain('Powerful but the sync drops rows');
    expect(card.textContent).toContain('We lost rows on every large sync.');
    expect(card.textContent).toContain('3 of 5');
    expect(card.textContent).toContain('2 of 5');
    expect(card.textContent).toContain('Approved');
    expect(card.querySelector('[data-testid="reply-body"]')?.textContent).toContain(
      'The sync bug was fixed in 2026.3.',
    );
    expect(card.querySelector('[data-testid="reply-warning"]')).toBeNull();
  });

  it('marks the active status tab with aria-pressed and reloads on a change', async () => {
    const { fixture, el, api } = await setup(makeApiMock([]));
    expect(buttonByText(el, 'Pending').getAttribute('aria-pressed')).toBe('true');
    expect(buttonByText(el, 'Published').getAttribute('aria-pressed')).toBe('false');
    buttonByText(el, 'Published').click();
    await flush(fixture);
    expect(api.listReplies).toHaveBeenLastCalledWith({
      status: 'published',
      page: 1,
      perPage: 100,
    });
    expect(buttonByText(el, 'Published').getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).toContain('No replies have this status.');
  });

  it('offers Approve and Reject on pending, Remove on published, and nothing otherwise', async () => {
    const { el } = await setup(
      makeApiMock([
        makeReply({ id: 'p' }),
        makeReply({ id: 'pub', status: 'published', published_at: '2026-09-02T00:00:00.000Z' }),
        makeReply({ id: 'rej', status: 'rejected', rejection_reason: 'Names the reviewer.' }),
        makeReply({ id: 'w', status: 'withdrawn' }),
        makeReply({ id: 'rm', status: 'removed', rejection_reason: 'A sales pitch.' }),
      ]),
    );
    const cards = [...el.querySelectorAll('[data-testid="reply-detail"]')] as HTMLElement[];
    const buttons = (card: HTMLElement) =>
      [...card.querySelectorAll('button')]
        .filter((b) => !b.closest('form[hidden]'))
        .map((b) => b.textContent?.trim());
    expect(buttons(cards[0]!)).toEqual(['Approve', 'Reject']);
    expect(buttons(cards[1]!)).toEqual(['Remove from the page']);
    expect(buttons(cards[2]!)).toEqual([]);
    expect(buttons(cards[3]!)).toEqual([]);
    expect(buttons(cards[4]!)).toEqual([]);
    // A decided row shows the reason the vendor sees.
    expect(cards[2]!.textContent).toContain('Names the reviewer.');
    expect(cards[4]!.textContent).toContain('A sales pitch.');
  });

  it('warns when the review left approved or the vendor no longer owns the product, and keeps Approve', async () => {
    const base = makeReply({ id: 'x' });
    const { el } = await setup(
      makeApiMock([
        makeReply({ id: 'a', review: { ...base.review, status: 'archived' } }),
        makeReply({ id: 'b', vendor_owns_product: false }),
      ]),
    );
    const [a, b] = [...el.querySelectorAll('[data-testid="reply-detail"]')] as HTMLElement[];
    const warnA = a!.querySelector('[data-testid="reply-warning"]')!;
    expect(warnA.textContent).toContain('The review is no longer approved');
    expect(b!.querySelector('[data-testid="reply-warning"]')?.textContent).toContain(
      'Autodesk no longer owns Dynamo for Revit',
    );
    const approve = buttonByText(a!, 'Approve');
    expect(approve.disabled).toBe(false);
    expect(approve.getAttribute('aria-describedby')).toContain(warnA.id);
  });

  it('warns on a reply whose review was removed (AECI-1643)', async () => {
    const base = makeReply({ id: 'x' });
    const { el } = await setup(
      makeApiMock([makeReply({ id: 'a', review: { ...base.review, status: 'removed' } })]),
    );
    const card = el.querySelector('[data-testid="reply-detail"]') as HTMLElement;
    expect(card.querySelector('[data-testid="reply-warning"]')?.textContent).toContain(
      'The review is no longer approved',
    );
  });

  it('says when the author email is unavailable', async () => {
    const { el } = await setup(makeApiMock([makeReply({ id: 'r1', author_email: null })]));
    expect(el.querySelector('[data-testid="reply-row"]')?.textContent).toContain('Not available');
  });

  it('approves in one click, drops the row, decrements the badge and announces it', async () => {
    const { fixture, el, api, store } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    buttonByText(el, 'Approve').click();
    await flush(fixture);
    expect(api.decide).toHaveBeenCalledWith('r1', {
      decision: 'approve',
      expected_updated_at: '2026-09-01T00:00:00.000Z',
    });
    expect(el.querySelector('[data-testid="reply-detail"]')).toBeNull();
    expect(store.pendingReviewResponses()).toBe(2);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Reply approved');
  });

  it('Reject opens the dialog on its title, naming the reply; the row holds no form (AECI-2549)', async () => {
    const { fixture, el } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    const d = await openDialog(fixture, el, 'Reject');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Reject this reply');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Reply from Autodesk on');
    expect(el.querySelector('form')).toBeNull();
    expect(buttonByText(el, 'Reject').hasAttribute('aria-expanded')).toBe(false);
  });

  it('requires a reason before it rejects, then sends the trimmed reason', async () => {
    const { fixture, el, api, store } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    const d = await openDialog(fixture, el, 'Reject');

    const textarea = d.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement;
    const label = d.querySelector(`label[for="${textarea.id}"]`);
    expect(label?.textContent).toContain('(required)');
    expect(textarea.required).toBe(true);

    submitForm(d);
    await flush(fixture);
    expect(api.decide).not.toHaveBeenCalled();
    const error = d.querySelector('[role="alert"]');
    expect(error?.textContent).toContain('Write a reason');
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(textarea.getAttribute('aria-describedby')).toContain(error!.id);

    typeReason(fixture, d, '  It names the reviewer.  ');
    expect(d.querySelector('[role="alert"]')).toBeNull();
    submitForm(d);
    await flush(fixture);
    expect(api.decide).toHaveBeenCalledWith('r1', {
      decision: 'reject',
      reason: 'It names the reviewer.',
      expected_updated_at: '2026-09-01T00:00:00.000Z',
    });
    expect(store.pendingReviewResponses()).toBe(2);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(el.querySelector('[data-testid="reply-detail"]')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Reply rejected');
  });

  it('removes a published reply only after the final confirm, without touching the pending badge', async () => {
    const api = makeApiMock([makeReply({ id: 'r1', status: 'published' })]);
    const { fixture, el, store } = await setup(api);
    const d = await openDialog(fixture, el, 'Remove from the page');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Remove this reply from the page');
    typeReason(fixture, d, '  A sales pitch.  ');
    submitForm(d);
    await flush(fixture);

    // The first submit sends nothing. It shows the confirm and locks the reason.
    expect(api.decide).not.toHaveBeenCalled();
    const confirm = d.querySelector('form:not([hidden]) [role="group"]') as HTMLElement;
    expect(confirm).not.toBeNull();
    expect(confirm.getAttribute('role')).toBe('group');
    const title = d.querySelector(`#${confirm.getAttribute('aria-labelledby')}`);
    const body = d.querySelector(`#${confirm.getAttribute('aria-describedby')}`);
    expect(title?.textContent).toContain('Remove this reply permanently?');
    expect(body?.textContent).toContain('Removal is final.');
    expect(body?.textContent).toContain('comes off the product page');
    expect(body?.textContent).toContain('Autodesk can never reply to this review again');
    expect(document.activeElement).toBe(confirm);
    expect((d.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement).readOnly).toBe(
      true,
    );
    expect(hasButton(d, 'Continue to removal')).toBe(false);

    buttonByText(d, 'Remove permanently').click();
    await flush(fixture);
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide).toHaveBeenCalledWith('r1', {
      decision: 'remove',
      reason: 'A sales pitch.',
      expected_updated_at: '2026-09-01T00:00:00.000Z',
    });
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(el.querySelector('[data-testid="reply-detail"]')).toBeNull();
    expect(store.pendingReviewResponses()).toBe(3);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Reply removed');
  });

  it('asks for a reason before it shows the remove confirm', async () => {
    const api = makeApiMock([makeReply({ id: 'r1', status: 'published' })]);
    const { fixture, el } = await setup(api);
    const d = await openDialog(fixture, el, 'Remove from the page');
    submitForm(d);
    await flush(fixture);
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('Write a reason');
    expect(d.querySelector('form:not([hidden]) [role="group"]')).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('cancels the remove confirm without a call, and reopens at the reason step', async () => {
    const api = makeApiMock([makeReply({ id: 'r1', status: 'published' })]);
    const { fixture, el } = await setup(api);
    let d = await openDialog(fixture, el, 'Remove from the page');
    typeReason(fixture, d, 'A sales pitch.');
    submitForm(d);
    await flush(fixture);
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
    // Reopening starts at the reason step again, with an empty reason.
    d = await openDialog(fixture, el, 'Remove from the page');
    expect(d.querySelector('form:not([hidden]) [role="group"]')).toBeNull();
    expect(hasButton(d, 'Continue to removal')).toBe(true);
    expect((d.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });

  it('goes back from the remove confirm to an editable reason without a call', async () => {
    const api = makeApiMock([makeReply({ id: 'r1', status: 'published' })]);
    const { fixture, el } = await setup(api);
    const d = await openDialog(fixture, el, 'Remove from the page');
    typeReason(fixture, d, 'A sales pitch.');
    submitForm(d);
    await flush(fixture);
    buttonByText(d, 'Edit the reason').click();
    await flush(fixture);
    const textarea = d.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement;
    expect(d.querySelector('form:not([hidden]) [role="group"]')).toBeNull();
    expect(textarea.readOnly).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(api.decide).not.toHaveBeenCalled();

    typeReason(fixture, d, 'It is a sales pitch.');
    submitForm(d);
    await flush(fixture);
    expect(api.decide).not.toHaveBeenCalled();
    buttonByText(d, 'Remove permanently').click();
    await flush(fixture);
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide).toHaveBeenCalledWith('r1', {
      decision: 'remove',
      reason: 'It is a sales pitch.',
      expected_updated_at: '2026-09-01T00:00:00.000Z',
    });
  });

  it('cancels the reason form without a call', async () => {
    const { fixture, el, api } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    const d = await openDialog(fixture, el, 'Reject');
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('cannot be closed while the decision runs (AECI-2549)', async () => {
    const api = makeApiMock([makeReply({ id: 'r1' })]);
    const pending = deferred<AdminReviewResponse>();
    api.decide.mockReturnValueOnce(pending.promise);
    const { fixture, el } = await setup(api);
    const d = await openDialog(fixture, el, 'Reject');
    typeReason(fixture, d, 'It names the reviewer.');
    submitForm(d);
    await flush(fixture);

    expect(d.getAttribute('aria-busy')).toBe('true');
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    d.querySelector('textarea')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    expect(d.textContent).toContain('Saving…');

    pending.resolve(makeReply({ id: 'r1', status: 'rejected' }));
    await flush(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
  });

  it('keeps the dialog open with a focused alert when the write fails (AECI-2549)', async () => {
    const api = makeApiMock([makeReply({ id: 'r1' })]);
    api.decide.mockRejectedValueOnce(apiError(500, 'INTERNAL'));
    const { fixture, el, store } = await setup(api);
    const d = await openDialog(fixture, el, 'Reject');
    typeReason(fixture, d, 'It names the reviewer.');
    submitForm(d);
    await afterClose(fixture);

    expect(dialog()).not.toBeNull();
    const alert = d.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Nothing was changed');
    expect(document.activeElement).toBe(alert);
    expect(el.querySelector('[data-testid="reply-detail"]')).not.toBeNull();
    expect(store.pendingReviewResponses()).toBe(3);
  });

  it('on 409 REVIEW_RESPONSE_WRONG_STATE says "Already changed" and reloads, without decrementing', async () => {
    const api = makeApiMock([makeReply({ id: 'r1' })]);
    api.decide.mockRejectedValueOnce(apiError(409, 'REVIEW_RESPONSE_WRONG_STATE'));
    const { fixture, el, store } = await setup(api);
    buttonByText(el, 'Approve').click();
    await flush(fixture);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Already changed');
    expect(api.listReplies).toHaveBeenCalledTimes(2);
    expect(store.pendingReviewResponses()).toBe(3);
  });

  it('sends the version of the card it decided, not a stale one (§11c.7)', async () => {
    const api = makeApiMock([makeReply({ id: 'r1', updated_at: '2026-09-05T12:34:56.789Z' })]);
    const { fixture, el } = await setup(api);
    buttonByText(el, 'Approve').click();
    await flush(fixture);
    expect(api.decide).toHaveBeenCalledWith('r1', {
      decision: 'approve',
      expected_updated_at: '2026-09-05T12:34:56.789Z',
    });
  });

  it('on 409 REVIEW_RESPONSE_CHANGED says the vendor changed it and reloads the new version', async () => {
    const api = makeApiMock([makeReply({ id: 'r1' })]);
    api.decide.mockRejectedValueOnce(apiError(409, 'REVIEW_RESPONSE_CHANGED'));
    const { fixture, el, store } = await setup(api);
    // The reload returns the vendor's edited reply, still pending.
    api.listReplies.mockResolvedValueOnce({
      data: [
        makeReply({
          id: 'r1',
          body: 'The vendor rewrote this reply.',
          updated_at: '2026-09-02T00:00:00.000Z',
        }),
      ],
      page: 1,
      perPage: 100,
      total: 1,
    });
    const d = await openDialog(fixture, el, 'Reject');
    typeReason(fixture, d, 'It names the reviewer.');
    submitForm(d);
    await afterClose(fixture);

    expect(dialog()).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'The vendor changed this reply. Read the new version before deciding.',
    );
    expect(api.listReplies).toHaveBeenCalledTimes(2);
    expect(el.querySelector('form:not([hidden])')).toBeNull();
    const card = el.querySelector('[data-testid="reply-detail"]')!;
    expect(card.textContent).toContain('The vendor rewrote this reply.');
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(store.pendingReviewResponses()).toBe(3);

    // The next decision names the new version.
    buttonByText(el, 'Approve').click();
    await flush(fixture);
    expect(api.decide).toHaveBeenLastCalledWith('r1', {
      decision: 'approve',
      expected_updated_at: '2026-09-02T00:00:00.000Z',
    });
  });

  it('keeps the row with an inline alert on any other failure', async () => {
    const api = makeApiMock([makeReply({ id: 'r1' })]);
    api.decide.mockRejectedValueOnce(apiError(500, 'INTERNAL'));
    const { fixture, el, store } = await setup(api);
    buttonByText(el, 'Approve').click();
    await flush(fixture);
    const card = el.querySelector('[data-testid="reply-detail"]')!;
    expect(card.querySelector('[role="alert"]')?.textContent).toContain('Nothing was changed');
    expect(store.pendingReviewResponses()).toBe(3);
  });

  it('shows the load failure with a retry', async () => {
    const api = makeApiMock([]);
    api.listReplies.mockRejectedValueOnce(new Error('offline'));
    const { fixture, el } = await setup(api);
    expectLoadFailurePanel(el, "We couldn't load review replies. Your session may have expired.");
    buttonByText(el, 'Try again').click();
    await flush(fixture);
    expect(api.listReplies).toHaveBeenCalledTimes(2);
    expect(hasButton(el, 'Try again')).toBe(false);
  });

  it('says when the server holds more rows than were loaded', async () => {
    const { el } = await setup(makeApiMock([makeReply({ id: 'r1' })], 140));
    expect(el.textContent).toContain('Showing the first 1 of 140 replies');
  });
  describe('AECI-2102 focus after a decision, and Escape in the reason form', () => {
    const disclosure = (el: HTMLElement, id: string) =>
      el.querySelector(`button[aria-controls="reply-${id}-detail"]`) as HTMLButtonElement;
    const detail = (el: HTMLElement, id: string) =>
      el.querySelector(`[id="reply-${id}-detail"]`) as HTMLElement;

    it('moves focus to the next row after a decision, then to the heading', async () => {
      const { fixture, el } = await setup(
        makeApiMock([makeReply({ id: 'r1' }), makeReply({ id: 'r2' })]),
      );
      buttonByText(detail(el, 'r1'), 'Approve').click();
      await flush(fixture);
      expect(document.activeElement).toBe(disclosure(el, 'r2'));
      buttonByText(detail(el, 'r2'), 'Approve').click();
      await flush(fixture);
      expect(document.activeElement?.id).toBe('admin-replies-heading');
    });

    it('moves focus to the alert after a failed decision', async () => {
      const api = makeApiMock([makeReply({ id: 'r1' })]);
      api.decide.mockRejectedValueOnce(apiError(500, 'INTERNAL'));
      const { fixture, el } = await setup(api);
      buttonByText(detail(el, 'r1'), 'Approve').click();
      await flush(fixture);
      const alert = el.querySelector('[id="reply-r1-failed"]');
      expect(alert?.getAttribute('role')).toBe('alert');
      expect(document.activeElement).toBe(alert);
    });

    it('moves focus to the next row after a dialog decision', async () => {
      const { fixture, el } = await setup(
        makeApiMock([makeReply({ id: 'r1' }), makeReply({ id: 'r2' })]),
      );
      const d = await openDialog(fixture, detail(el, 'r1'), 'Reject');
      typeReason(fixture, d, 'It names the reviewer.');
      submitForm(d);
      await afterClose(fixture);
      expect(document.activeElement).toBe(disclosure(el, 'r2'));
    });

    it('Escape in the reason form closes the dialog and returns focus to Reject', async () => {
      const { fixture, el, api } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
      const d = await openDialog(fixture, detail(el, 'r1'), 'Reject');
      const textarea = d.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement;
      textarea.focus();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await afterClose(fixture);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(buttonByText(detail(el, 'r1'), 'Reject'));
      expect(api.decide).not.toHaveBeenCalled();
    });

    it('Escape at the remove confirm returns focus to Remove from the page', async () => {
      const { fixture, el } = await setup(
        makeApiMock([makeReply({ id: 'r1', status: 'published' })]),
      );
      const d = await openDialog(fixture, detail(el, 'r1'), 'Remove from the page');
      typeReason(fixture, d, 'A sales pitch.');
      submitForm(d);
      await flush(fixture);
      const confirm = d.querySelector('form:not([hidden]) [role="group"]') as HTMLElement;
      confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await afterClose(fixture);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(buttonByText(detail(el, 'r1'), 'Remove from the page'));
    });
  });
});

// AECI-1949: the per-person filter and the link to the account page.
describe('ReviewResponseQueue per-person filter (AECI-1949)', () => {
  const PERSON = '00000000-0000-4000-8000-000000000999';

  it('sends ?account= as account_id and shows the filter bar', async () => {
    const api = makeApiMock([makeReply({ id: 'x1', author_profile_id: PERSON })]);
    const { el } = await setup(api, 3, `/?account=${PERSON}`);
    expect(api.listReplies).toHaveBeenCalledWith(expect.objectContaining({ account_id: PERSON }));
    const bar = el.querySelector('[data-testid="queue-account-filter"]');
    expect(bar?.textContent).toContain('Showing items by seat@autodesk.example.');
    expect(bar?.querySelector('a')?.getAttribute('href')).toBe(`/admin/users/${PERSON}`);
  });

  it('Clear filter drops the param and reloads every account', async () => {
    const api = makeApiMock([makeReply({ id: 'x1', author_profile_id: PERSON })]);
    const { el, fixture } = await setup(api, 3, `/?account=${PERSON}`);
    el.querySelector<HTMLButtonElement>('[data-testid="queue-account-clear"]')!.click();
    await flush(fixture);
    await flush(fixture);
    expect(api.listReplies).toHaveBeenCalledTimes(2);
    expect(api.listReplies.mock.calls[1]![0]).not.toHaveProperty('account_id');
    expect(el.querySelector('[data-testid="queue-account-filter"]')).toBeNull();
  });

  it('links the address to /admin/users/:id', async () => {
    const api = makeApiMock([makeReply({ id: 'x1', author_profile_id: PERSON })]);
    const { el } = await setup(api);
    const link = [...el.querySelectorAll('a')].find(
      (a) => a.textContent?.trim() === 'seat@autodesk.example',
    );
    expect(link?.getAttribute('href')).toBe(`/admin/users/${PERSON}`);
  });
});

describe('ReviewResponseQueue — a banned author (AECI-2232)', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('marks the author Banned, offers no Approve and says why, but keeps Reject', async () => {
    const { el } = await setup(makeApiMock([makeReply({ id: 'r1', author_banned: true })]));
    expect(el.querySelector('[data-testid="author-banned"]')?.textContent).toContain('Banned');
    expect(hasButton(el, 'Approve')).toBe(false);
    expect(el.querySelector('[data-testid="approve-refused"]')?.textContent).toContain(
      'The seat that wrote this reply is banned',
    );
    expect(hasButton(el, 'Reject')).toBe(true);
  });

  it('shows nothing extra when the author is not banned', async () => {
    const { el } = await setup(makeApiMock([makeReply({ id: 'r1' })]));
    expect(el.querySelector('[data-testid="author-banned"]')).toBeNull();
    expect(el.querySelector('[data-testid="approve-refused"]')).toBeNull();
    expect(hasButton(el, 'Approve')).toBe(true);
  });
});
