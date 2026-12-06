import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccountProfileResponse, AccountReview, AccountReviewsResponse } from '@aeci/shared';

import { Analytics } from '../analytics/analytics';
import { AuthService } from '../auth/auth.service';
import { AccountApi } from './account-api';
import { AccountPage } from './account';
import { FoundViaField } from '../shared/found-via/found-via-field';
import { ProfileDetailsForm } from './profile-details/profile-details-form';

const PROFILE: AccountProfileResponse = {
  user_id: 'user-uuid-1',
  email: 'dana@example.com',
  display_name: 'Dana Reviewer',
  role: 'reviewer',
  // AECI-922: all three queue counts, null together for a non-admin.
  pending_reviews: null,
  pending_requests: null,
  pending_claims: null,
  pending_reindex: null,
  listing_view_preference: null,
};

const REVIEWS: AccountReview[] = [
  {
    id: 'review-1',
    product: { id: 'prod-1', name: 'Procore', slug: 'procore' },
    rating_overall: 5,
    rating_onboarding: 4,
    title: 'Rolled out across two studios',
    status: 'approved',
    rejection_reason: null,
    created_at: '2024-06-10T00:00:00.000Z',
    updates: [],
  },
  {
    id: 'review-2',
    product: { id: 'prod-2', name: 'Revit', slug: 'revit' },
    rating_overall: 2,
    rating_onboarding: 1,
    title: 'Not the right fit',
    status: 'rejected',
    rejection_reason: 'Off-topic — not about the product.',
    created_at: '2024-06-01T00:00:00.000Z',
    updates: [],
  },
];

function reviewsPage(
  data: AccountReview[],
  total = data.length,
  page = 1,
  perPage = 24,
): AccountReviewsResponse {
  return { data, page, perPage, total };
}

/** Macrotask boundary — drains afterNextRender's async load + the async
 *  `validateStandardSchema` resource (mirrors the login/request-form harness). */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

interface ApiMock {
  getProfile: ReturnType<typeof vi.fn>;
  updateProfile: ReturnType<typeof vi.fn>;
  deleteAccount: ReturnType<typeof vi.fn>;
  listReviews: ReturnType<typeof vi.fn>;
  listAudiences: ReturnType<typeof vi.fn>;
}

interface AuthMock {
  signOut: ReturnType<typeof vi.fn>;
}

/** The identity reset both exit paths must perform (AECI-649 / ANALYTICS.md §8). */
let resetIdentitySpy: ReturnType<typeof vi.fn>;
let onboardingCompletedSpy: ReturnType<typeof vi.fn>;
let onboardingSkippedSpy: ReturnType<typeof vi.fn>;

function makeApiMock(): ApiMock {
  return {
    getProfile: vi.fn(async () => ({ ...PROFILE })),
    updateProfile: vi.fn(async (input: { display_name: string | null }) => ({
      ...PROFILE,
      display_name: input.display_name,
    })),
    deleteAccount: vi.fn(async () => ({ message: 'gone' })),
    listReviews: vi.fn(async () => reviewsPage([...REVIEWS])),
    listAudiences: vi.fn(async () => []),
  };
}

let assignSpy: ReturnType<typeof vi.fn>;

async function setup(
  api: ApiMock = makeApiMock(),
  auth: AuthMock = { signOut: vi.fn(async () => undefined) },
) {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AccountApi, useValue: api },
      { provide: AuthService, useValue: auth },
      {
        provide: Analytics,
        useValue: {
          resetIdentity: resetIdentitySpy,
          onboardingCompleted: onboardingCompletedSpy,
          onboardingSkipped: onboardingSkippedSpy,
          reviewUpdateSubmitted: vi.fn(),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(AccountPage);
  fixture.detectChanges();
  // Drain afterNextRender (the identity fetch) before asserting the loaded view.
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, auth, el: fixture.nativeElement as HTMLElement };
}

function typeName(fixture: ComponentFixture<unknown>, value: string) {
  const input = (fixture.nativeElement as HTMLElement).querySelector(
    '#account-display-name',
  ) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('blur'));
}

async function submitNameForm(fixture: ComponentFixture<unknown>) {
  const formEl = (fixture.nativeElement as HTMLElement).querySelector('form') as HTMLFormElement;
  formEl.dispatchEvent(new Event('submit'));
  await settle();
  fixture.detectChanges();
}

describe('AccountPage', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    // The page runs in the BROWSER platform (it must — identity loads in
    // `afterNextRender`). Stub `window.matchMedia` defensively for any CDK /
    // overlay code that probes it; this environment doesn't implement it.
    if (typeof window.matchMedia !== 'function') {
      window.matchMedia = ((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    }
    assignSpy = vi.fn();
    resetIdentitySpy = vi.fn(async () => undefined);
    onboardingCompletedSpy = vi.fn();
    onboardingSkippedSpy = vi.fn();
    try {
      vi.spyOn(globalThis.location, 'assign').mockImplementation(assignSpy as () => void);
    } catch {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { assign: assignSpy, href: 'http://localhost/' },
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('fetches and renders the read-only email and the editable display name', async () => {
    const { el } = await setup();
    expect(el.textContent).toContain('dana@example.com');
    const input = el.querySelector('#account-display-name') as HTMLInputElement;
    expect(input.value).toBe('Dana Reviewer');
    // A real <label for> names the input (never placeholder-as-label).
    expect(el.querySelector('label[for="account-display-name"]')).not.toBeNull();
  });

  it('shows the retryable "session expired" state when the fetch fails', async () => {
    const api = makeApiMock();
    api.getProfile.mockRejectedValueOnce(new Error('401'));
    const { el } = await setup(api);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('session may have expired');
    expect(el.querySelector('a[href="/auth/login?return=%2Faccount"]')).not.toBeNull();
  });

  it('offers a retry, not "sign in again", on 503 PROFILE_UNAVAILABLE and recovers (AECI-770)', async () => {
    const api = makeApiMock();
    api.getProfile.mockRejectedValueOnce(
      new HttpErrorResponse({
        status: 503,
        error: { error: { code: 'PROFILE_UNAVAILABLE', message: 'x' }, trace_id: 't' },
      }),
    );
    // The reviews fetch raced the self-heal and 401'd.
    api.listReviews.mockRejectedValueOnce(new HttpErrorResponse({ status: 401 }));
    const { fixture, el } = await setup(api);

    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      "couldn't finish setting up your account",
    );
    expect(el.querySelector('a[href^="/auth/login"]')).toBeNull();

    const retry = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Try again'),
    ) as HTMLButtonElement;
    retry.click();
    await fixture.whenStable();
    await settle();
    fixture.detectChanges();

    expect(api.getProfile).toHaveBeenCalledTimes(2);
    expect((el.querySelector('#account-display-name') as HTMLInputElement).value).toBe(
      'Dana Reviewer',
    );
    // A successful identity load re-runs the reviews fetch that lost the race.
    expect(api.listReviews).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Rolled out across two studios');
  });

  // AECI-829 (WCAG 4.1.3): the loading line is replaced by the loaded account,
  // so one persistent status region carries the transition.
  it('announces loading, then loaded, in a status region that is always rendered', async () => {
    const api = makeApiMock();
    let resolveProfile!: (value: typeof PROFILE) => void;
    api.getProfile.mockReturnValueOnce(
      new Promise<typeof PROFILE>((resolve) => (resolveProfile = resolve)),
    );
    const { fixture, el } = await setup(api);
    const status = () => el.querySelector('[data-testid="account-load-status"]');

    expect(status()?.getAttribute('role')).toBe('status');
    expect(status()?.getAttribute('aria-live')).toBe('polite');
    expect(status()?.textContent?.trim()).toBe('Loading your account…');
    const region = status();

    resolveProfile({ ...PROFILE });
    await fixture.whenStable();
    await settle();
    fixture.detectChanges();

    // Same node: a region created alongside its text is not announced.
    expect(status()).toBe(region);
    expect(status()?.textContent?.trim()).toBe('Your account has loaded.');
  });

  it('leaves the status region empty on a failed load, which has its own alert', async () => {
    const api = makeApiMock();
    api.getProfile.mockRejectedValueOnce(new Error('401'));
    const { el } = await setup(api);
    expect(el.querySelector('[data-testid="account-load-status"]')?.textContent?.trim()).toBe('');
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('saves a new display name via PATCH and confirms success', async () => {
    const { fixture, el, api } = await setup();
    typeName(fixture, '  New Name  ');
    await settle();
    fixture.detectChanges();
    await submitNameForm(fixture);

    expect(api.updateProfile).toHaveBeenCalledTimes(1);
    // The value is trimmed before it reaches the API.
    expect(api.updateProfile).toHaveBeenCalledWith({ display_name: 'New Name' });
    // The page-level load status region (AECI-829) comes first in the DOM.
    const notices = [...el.querySelectorAll('[role="status"]')].map((n) => n.textContent ?? '');
    expect(notices.some((t) => t.includes('Display name updated'))).toBe(true);
  });

  it('keeps Save enabled on a blank name, then shows the error and focuses the field (AECI-831)', async () => {
    const api = makeApiMock();
    const { fixture, el } = await setup(api);
    typeName(fixture, '   ');
    await settle();
    fixture.detectChanges();

    const button = el.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await submitNameForm(fixture);
    fixture.detectChanges();

    expect(api.updateProfile).not.toHaveBeenCalled();
    expect(el.querySelector('#account-display-name-error')).not.toBeNull();
    expect(document.activeElement).toBe(el.querySelector('#account-display-name'));
  });

  it('surfaces a retryable notice when the save fails and keeps the button enabled', async () => {
    const api = makeApiMock();
    api.updateProfile.mockRejectedValueOnce(new Error('boom'));
    const { fixture, el } = await setup(api);
    typeName(fixture, 'Another Name');
    await settle();
    fixture.detectChanges();
    await submitNameForm(fixture);

    expect(el.textContent).toContain('Something went wrong');
    const button = el.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  // The standalone Sign out button was removed (AECI-986) — sign-out lives in
  // the persistent account menus, and the delete flow below still exits the
  // session itself.

  it('deletes the account, then signs out and redirects home', async () => {
    const { fixture, api, auth } = await setup();
    await (
      fixture.componentInstance as unknown as { onConfirmDelete(): Promise<void> }
    ).onConfirmDelete();

    expect(api.deleteAccount).toHaveBeenCalledTimes(1);
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(assignSpy).toHaveBeenCalledWith('/');
    // The deleted account is the one case where a persisted PostHog distinct id
    // would outlive the person it names (ANALYTICS.md §8), so the reset happens
    // unconditionally — before the redirect, and even though `signOut()` here is
    // best-effort.
    expect(resetIdentitySpy).toHaveBeenCalledTimes(1);
    expect(resetIdentitySpy.mock.invocationCallOrder[0]).toBeLessThan(
      assignSpy.mock.invocationCallOrder[0],
    );
  });

  it('surfaces a retryable error and does NOT redirect when the delete fails', async () => {
    const api = makeApiMock();
    api.deleteAccount.mockRejectedValueOnce(new Error('boom'));
    const { fixture } = await setup(api);
    const instance = fixture.componentInstance as unknown as {
      onConfirmDelete(): Promise<void>;
      deleteFailed(): boolean;
      deleting(): boolean;
    };
    await instance.onConfirmDelete();
    fixture.detectChanges();

    // The retryable notice renders inside the (now-closed) dialog overlay; assert
    // the state that drives it. No redirect — the account still exists.
    expect(assignSpy).not.toHaveBeenCalled();
    expect(instance.deleteFailed()).toBe(true);
    expect(instance.deleting()).toBe(false);
  });

  it('renders the user’s reviews with a product link and a per-review status badge', async () => {
    const { el, api } = await setup();

    expect(api.listReviews).toHaveBeenCalledTimes(1);
    // Each review links to its product detail page.
    expect(el.querySelector('a[href="/products/procore"]')?.textContent).toContain('Procore');
    expect(el.querySelector('a[href="/products/revit"]')).not.toBeNull();
    // The review title + ratings render.
    expect(el.textContent).toContain('Rolled out across two studios');
    expect(el.textContent).toContain('5/5');
    // Status badges reflect each status.
    const badges = [...el.querySelectorAll('aec-review-status-badge')].map((b) =>
      b.textContent?.trim(),
    );
    expect(badges).toContain('Approved');
    expect(badges).toContain('Not published');
  });

  it('shows the rejection reason only for a rejected review', async () => {
    const { el } = await setup();
    expect(el.textContent).toContain('Off-topic — not about the product.');
  });

  it('shows a removed review as Removed, with the date and reason, and no update button (AECI-1643)', async () => {
    const api = makeApiMock();
    api.listReviews.mockResolvedValue(
      reviewsPage([
        {
          id: 'review-3',
          product: { id: 'prod-3', name: 'Bluebeam', slug: 'bluebeam' },
          rating_overall: 1,
          rating_onboarding: 1,
          title: 'Stay away',
          status: 'removed',
          rejection_reason: null,
          removed_at: '2026-11-09T12:00:00.000Z',
          removal_reason: 'Written by a competitor.',
          created_at: '2026-10-01T00:00:00.000Z',
          updates: [],
        },
      ]),
    );
    const { el } = await setup(api);
    const row = el.querySelector('#your-reviews li.py-4') as HTMLElement;
    expect(row.querySelector('aec-review-status-badge')?.textContent?.trim()).toBe('Removed');
    const notice = row.querySelector('[data-testid="account-review-removed"]');
    expect(notice?.textContent).toContain('We removed this review from the product page on');
    expect(notice?.textContent).toContain('Nov 9, 2026');
    expect(notice?.textContent).toContain('Written by a competitor.');
    expect(
      [...row.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Add an update'),
    ).toBe(false);
  });

  it('shows a withdrawn review as Withdrawn, with the date, no reason and no update button (AECI-2339)', async () => {
    const api = makeApiMock();
    api.listReviews.mockResolvedValue(
      reviewsPage([
        {
          id: 'review-4',
          product: { id: 'prod-4', name: 'Procore', slug: 'procore' },
          rating_overall: 4,
          rating_onboarding: 4,
          title: 'Changed my mind',
          status: 'withdrawn',
          rejection_reason: null,
          removed_at: null,
          removal_reason: null,
          withdrawn_at: '2026-12-03T12:00:00.000Z',
          created_at: '2026-10-01T00:00:00.000Z',
          updates: [],
        },
      ]),
    );
    const { el } = await setup(api);
    const row = el.querySelector('#your-reviews li.py-4') as HTMLElement;
    expect(row.querySelector('aec-review-status-badge')?.textContent?.trim()).toBe('Withdrawn');
    const notice = row.querySelector('[data-testid="account-review-withdrawn"]');
    expect(notice?.textContent).toContain('We withdrew this review at your request on');
    expect(notice?.textContent).toContain('Dec 3, 2026');
    expect(notice?.textContent).toContain('still your one review of this product');
    expect(row.querySelector('[data-testid="account-review-removed"]')).toBeNull();
    expect(
      [...row.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Add an update'),
    ).toBe(false);
  });

  it('shows no removal notice on a review that was not removed', async () => {
    const { el } = await setup();
    expect(el.querySelector('[data-testid="account-review-removed"]')).toBeNull();
  });

  it('offers "Add an update" on the approved row only (AECI-1613)', async () => {
    const { el } = await setup();
    const rows = [...el.querySelectorAll('#your-reviews li.py-4')] as HTMLElement[];
    const hasButton = (row: HTMLElement) =>
      [...row.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Add an update');
    expect(rows.map(hasButton)).toEqual([true, false]);
  });

  it('appends a sent update to its row and hides "Add an update" (AECI-1613)', async () => {
    const api = makeApiMock() as ApiMock & { submitReviewUpdate: ReturnType<typeof vi.fn> };
    api.submitReviewUpdate = vi.fn(async () => ({
      update: {
        id: '00000000-0000-4000-8000-000000000301',
        status: 'pending',
        body: 'x'.repeat(60),
        rating_overall: null,
        rating_onboarding: null,
        rejection_reason: null,
        published_at: null,
        moderated_at: null,
        created_at: '2026-10-05T10:00:00.000Z',
      },
    }));
    const { fixture, el } = await setup(api);
    const row = () => el.querySelector('#your-reviews li.py-4') as HTMLElement;
    const open = [...row().querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Add an update',
    )!;
    open.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const textarea = row().querySelector('textarea')!;
    textarea.value = 'x'.repeat(60);
    textarea.dispatchEvent(new Event('input'));
    row()
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { cancelable: true }));
    await fixture.whenStable();
    await settle();
    fixture.detectChanges();

    expect(api.submitReviewUpdate).toHaveBeenCalledWith('review-1', { body: 'x'.repeat(60) });
    expect(row().querySelectorAll('[data-testid="account-review-update"]')).toHaveLength(1);
    expect(row().textContent).toContain('Pending review');
    expect(
      [...row().querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Add an update'),
    ).toBe(false);
  });

  it('shows the empty state when the user has no reviews', async () => {
    const api = makeApiMock();
    api.listReviews.mockResolvedValueOnce(reviewsPage([]));
    const { el } = await setup(api);
    expect(el.textContent).toContain("haven't submitted any reviews");
    expect(el.querySelector('aec-review-status-badge')).toBeNull();
  });

  it('shows a retryable notice when the reviews fetch fails', async () => {
    const api = makeApiMock();
    api.listReviews.mockRejectedValueOnce(new Error('boom'));
    const { el } = await setup(api);
    expect(el.textContent).toContain("We couldn't load your reviews");
  });

  it('appends the next page when "Load more" is clicked', async () => {
    const api = makeApiMock();
    // Page 1: one review, but two exist total → "Load more" shows.
    api.listReviews.mockImplementation(async (query?: { page?: number }) =>
      query?.page === 2 ? reviewsPage([REVIEWS[1]], 2, 2) : reviewsPage([REVIEWS[0]], 2, 1),
    );
    const { fixture, el } = await setup(api);

    expect(el.textContent).toContain('Rolled out across two studios');
    expect(el.textContent).not.toContain('Not the right fit');

    const loadMore = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.trim().startsWith('Load more'),
    ) as HTMLButtonElement;
    expect(loadMore).toBeDefined();
    loadMore.click();
    await settle();
    fixture.detectChanges();

    expect(api.listReviews).toHaveBeenCalledTimes(2);
    expect(api.listReviews).toHaveBeenLastCalledWith({ page: 2, perPage: 24 });
    expect(el.textContent).toContain('Not the right fit');
  });

  it('keeps the delete dialog wrapper free of a prohibited aria-labelledby and a sane heading order', async () => {
    const { el } = await setup();
    // The role-less <brn-dialog> wrapper must NOT carry aria-labelledby (axe
    // `aria-prohibited-attr`); the accessible name comes from `brnDialogTitle`
    // on the role="dialog" overlay, asserted by the e2e axe pass when open.
    const dialog = el.querySelector('brn-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute('aria-labelledby')).toBe(false);
    // h1 first, then section h2s (axe heading-order).
    const headings = Array.from(el.querySelectorAll('h1, h2')).map((h) => h.tagName);
    expect(headings[0]).toBe('H1');
    expect(headings.slice(1).every((t) => t === 'H2')).toBe(true);
  });

  // ── AECI-1616 (counsel Q10): what a deletion keeps, before confirming ──
  it('says, before the confirmation, that private messages stay for 2 years without the name', async () => {
    const { fixture, el } = await setup();
    const section = el.querySelector('[data-testid="account-delete-messages"]');
    expect(section?.textContent?.replace(/\s+/g, ' ')).toContain(
      'If you sent messages to another company in a private conversation, they stay with the conversation for 2 years after its last message, with your name removed. The text may still identify you.',
    );
    // Legal branch 6 (ruling 45): the rest of the Privacy Policy's "Deletion" list, then the
    // Retention link. AECI-1915: a space separates the sentence from the link.
    const kept = el.querySelector('[data-testid="account-delete-kept"]');
    expect(kept?.textContent?.replace(/\s+/g, ' ')).toContain(
      'We also keep the record of what you submitted or changed, any agreement you accepted for a company, and what the law requires us to keep, such as a record tied to a legal request. Our record of the emails we sent you keeps your address, in a scrambled form, for up to 400 days. Our analytics provider also keeps copies of our records of what you did. Copies of what you sent us stay in our request tracker and support mailbox until we remove them by hand. Read the Retention',
    );
    const link = kept?.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/legal/privacy');
    expect(link?.textContent).toContain('Retention section of our Privacy Policy');
    // AECI-1972 (ruling 59, replacing ruling 47): a review never showed the name or
    // profile, and its text stays as written.
    const published =
      "Reviews you've published stay online. They never showed your name or profile, and they are no longer linked to your account. The text stays as written, so anything in it that identifies you will remain visible.";
    const deleteSection = el.querySelector('#delete-account');
    expect(deleteSection?.textContent?.replace(/\s+/g, ' ')).toContain(published);

    // The confirmation dialog repeats it, above "Delete my account".
    const trigger = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete account',
    ) as HTMLButtonElement;
    trigger.click();
    await settle();
    fixture.detectChanges();
    const dialogLine = document.querySelector('[data-testid="account-delete-dialog-messages"]');
    expect(dialogLine?.textContent?.replace(/\s+/g, ' ')).toContain(
      'with your name removed. The text may still identify you.',
    );
    // The destructive confirmation is the shared danger button, not a primary.
    const confirm = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete my account',
    ) as HTMLButtonElement;
    expect(confirm.getAttribute('data-variant')).toBe('danger');
    expect(confirm.getAttribute('type')).toBe('button');
    expect(confirm.className).toContain('bg-(--status-error)');
    // Ruling 59 reaches the dialog, and it lists the same kept records as the page.
    const description = document.querySelector('[brnDialogDescription]');
    expect(description?.textContent?.replace(/\s+/g, ' ')).toContain(published);
    expect(description?.textContent).not.toContain('anonymized');
    const dialogKept = document.querySelector('[data-testid="account-delete-dialog-kept"]');
    expect(dialogKept?.textContent?.replace(/\s+/g, ' ')).toContain(
      'what the law requires us to keep, such as a record tied to a legal request.',
    );
    // AECI-2392 (ruling 87): the email send record and the analytics provider's copies.
    expect(dialogKept?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Our record of the emails we sent you keeps your address, in a scrambled form, for up to 400 days. Our analytics provider also keeps copies of our records of what you did.',
    );
    // AECI-2396 (ruling 88): the request tracker and support mailbox copies.
    expect(dialogKept?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Copies of what you sent us stay in our request tracker and support mailbox until we remove them by hand.',
    );
  });

  // ── AECI-2383 (ruling 86): withdraw a review before deleting the account ──
  it('tells the reader, on the page and in the dialog, to withdraw a review before deleting', async () => {
    const { fixture, el } = await setup();
    const withdraw =
      "If you want a review taken down, ask us to withdraw it before you delete your account. After that, we may not be able to confirm it's yours.";
    const line = el.querySelector('#delete-account [data-testid="account-delete-withdraw"]');
    expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe(withdraw);
    const trigger = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete account',
    ) as HTMLButtonElement;
    trigger.click();
    await settle();
    fixture.detectChanges();
    const dialogLine = document.querySelector('[data-testid="account-delete-dialog-withdraw"]');
    expect(dialogLine?.textContent?.replace(/\s+/g, ' ').trim()).toBe(withdraw);
  });

  // ── AECI-1637: the sign-in Terms acceptance record is kept ────────────
  it('says, before the confirmation, that the Terms acceptance record is kept for 6 years', async () => {
    const { fixture, el } = await setup();
    const line = el.querySelector('[data-testid="account-delete-terms"]');
    expect(line?.textContent?.replace(/\s+/g, ' ')).toContain(
      'When you sign in, we record that you accepted the Terms of Service. We keep that record for 6 years after you delete your account.',
    );
    const trigger = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete account',
    ) as HTMLButtonElement;
    trigger.click();
    await settle();
    fixture.detectChanges();
    const dialogLine = document.querySelector('[data-testid="account-delete-dialog-terms"]');
    expect(dialogLine?.textContent?.replace(/\s+/g, ' ')).toContain(
      'We keep the record that you accepted the Terms of Service when you signed in for 6 years after you delete your account.',
    );
  });

  // ── AECI-1665: copyright notices that name the account are kept ────────
  it('says, before the confirmation, that copyright notices are kept for 3 years', async () => {
    const { fixture, el } = await setup();
    const line = el.querySelector('[data-testid="account-delete-copyright"]');
    expect(line?.textContent?.replace(/\s+/g, ' ')).toContain(
      'If we received a copyright notice or counter-notice that names your account, we keep it for 3 years after we close the matter. It is no longer linked to your account.',
    );
    const trigger = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete account',
    ) as HTMLButtonElement;
    trigger.click();
    await settle();
    fixture.detectChanges();
    const dialogLine = document.querySelector('[data-testid="account-delete-dialog-copyright"]');
    expect(dialogLine?.textContent?.replace(/\s+/g, ' ')).toContain(
      'We keep copyright notices and counter-notices that name your account for 3 years after we close the matter.',
    );
  });

  // ── AECI-1296: About you + the onboarding card ─────────────────────────
  it('shows the onboarding card only while onboarding is pending', async () => {
    const pendingApi = makeApiMock();
    pendingApi.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'pending' });
    const pending = await setup(pendingApi);
    expect(pending.el.querySelector('[data-testid="onboarding-card"]')).not.toBeNull();
    TestBed.resetTestingModule();

    const doneApi = makeApiMock();
    doneApi.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'completed' });
    const done = await setup(doneApi);
    expect(done.el.querySelector('[data-testid="onboarding-card"]')).toBeNull();
    // The About you section is always there.
    expect(done.el.querySelector('[data-testid="about-you"]')).not.toBeNull();
  });

  // AECI-2208 (ruling 2): "How did you find us?" is the last About you question on
  // /account too, filled with the stored answer.
  describe('How did you find us?', () => {
    const DETAILS = {
      company_type: 'engineer' as const,
      company_size: null,
      primary_role: 'IT' as const,
      firm_name: null,
      linkedin_url: null,
      audience_ids: [],
      found_via: 'ai_tool' as const,
      found_via_detail: 'best estimating integrations',
    };

    it('shows the field filled with the stored answer', async () => {
      const api = makeApiMock();
      api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'completed', details: DETAILS });
      const { el } = await setup(api);
      const about = el.querySelector('[data-testid="about-you"]')!;
      const field = about.querySelector('aec-found-via-field');
      expect(field).not.toBeNull();
      expect(field!.textContent).toContain('ChatGPT, Claude, Perplexity or another AI tool');
      expect(about.querySelector<HTMLInputElement>('[data-testid="found-via-detail"]')!.value).toBe(
        'best estimating integrations',
      );
      // It relays to the About you live region rather than adding its own.
      expect(field!.querySelector('[role="status"]')).toBeNull();
    });

    it('sends the pair with the About you save', async () => {
      const api = makeApiMock();
      api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'completed', details: DETAILS });
      api.updateProfile.mockImplementation(async () => ({
        ...PROFILE,
        onboarding: 'completed',
        details: DETAILS,
      }));
      const { fixture, el } = await setup(api);
      (el.querySelector('[data-testid="about-you"]') as HTMLFormElement).dispatchEvent(
        new Event('submit'),
      );
      await settle();
      fixture.detectChanges();
      expect(api.updateProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          found_via: 'ai_tool',
          found_via_detail: 'best estimating integrations',
        }),
      );
      // Already completed, so no onboarding event fires.
      expect(onboardingCompletedSpy).not.toHaveBeenCalled();
    });

    it('clearing the choice sends a clear for both columns', async () => {
      const api = makeApiMock();
      api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'completed', details: DETAILS });
      api.updateProfile.mockImplementation(async () => ({
        ...PROFILE,
        onboarding: 'completed',
        details: { ...DETAILS, found_via: null, found_via_detail: null },
      }));
      const { fixture, el } = await setup(api);
      const field = fixture.debugElement.query(By.directive(FoundViaField))
        .componentInstance as unknown as { choose(v: string | null): void };
      field.choose(null);
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="found-via-detail"]')).toBeNull();
      (el.querySelector('[data-testid="about-you"]') as HTMLFormElement).dispatchEvent(
        new Event('submit'),
      );
      await settle();
      fixture.detectChanges();
      expect(api.updateProfile).toHaveBeenCalledWith(
        expect.objectContaining({ found_via: '', found_via_detail: '' }),
      );
    });

    it('announces the follow-up box in the About you live region', async () => {
      const api = makeApiMock();
      api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'completed' });
      const { fixture, el } = await setup(api);
      const field = fixture.debugElement.query(By.directive(FoundViaField))
        .componentInstance as unknown as { choose(v: string | null): void };
      field.choose('search');
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="about-status"]')!.textContent?.trim()).toBe(
        'A follow-up question appeared: What did you search for?',
      );
    });
  });

  it('"Not now" records a skip and hides the card', async () => {
    const api = makeApiMock();
    api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'pending' });
    const { fixture, el } = await setup(api);
    (el.querySelector('[data-testid="onboarding-dismiss"]') as HTMLButtonElement).click();
    await settle();
    fixture.detectChanges();
    expect(api.updateProfile).toHaveBeenCalledWith({ onboarding: 'skipped' });
    expect(onboardingSkippedSpy).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="onboarding-card"]')).toBeNull();
  });

  it('saving About you while pending completes onboarding', async () => {
    const api = makeApiMock();
    api.getProfile.mockResolvedValue({
      ...PROFILE,
      onboarding: 'pending',
      details: {
        company_type: 'engineer',
        company_size: null,
        primary_role: 'IT',
        firm_name: 'Acme',
        linkedin_url: null,
        audience_ids: [],
        found_via: null,
        found_via_detail: null,
      },
    });
    api.updateProfile.mockImplementation(async () => ({ ...PROFILE, onboarding: 'completed' }));
    const { fixture, el } = await setup(api);
    (el.querySelector('[data-testid="about-you"]') as HTMLFormElement).dispatchEvent(
      new Event('submit'),
    );
    await settle();
    fixture.detectChanges();
    expect(api.updateProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        company_type: 'engineer',
        primary_role: 'IT',
        firm_name: 'Acme',
        onboarding: 'completed',
      }),
    );
    expect(onboardingCompletedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'account', company_type: 'engineer', found_via: null }),
    );
    expect(el.querySelector('[data-testid="onboarding-card"]')).toBeNull();
  });

  it('announces the vendor branch in the About you live region', async () => {
    const { fixture, el } = await setup();
    const status = el.querySelector('[data-testid="about-status"]')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent?.trim()).toBe('');
    const form = fixture.debugElement.query(
      (d) => d.componentInstance instanceof ProfileDetailsForm,
    ).componentInstance as unknown as { setCompanyType(v: string | null): void };
    form.setCompanyType('software_vendor');
    fixture.detectChanges();
    expect(status.textContent?.trim()).toBe(
      'Company size, audiences and firm name were removed from the form. The role list now shows software company roles.',
    );
  });

  // ── AECI-987: the 7xl canvas, the section nav, the section order ──────────
  it('sits on the 7xl canvas with a sticky section nav of absolute links from lg', async () => {
    const { el } = await setup();
    const canvas = el.querySelector('[data-testid="page-canvas"]');
    expect(canvas?.classList).toContain('max-w-7xl');
    expect(canvas?.classList).not.toContain('max-w-2xl');

    const nav = el.querySelector('nav[data-testid="account-nav"]')!;
    expect(nav.getAttribute('aria-label')).toBe('Account sections');
    // Sticky on the grid child itself, so it travels the full grid row.
    expect(nav.classList).toContain('lg:sticky');
    expect(nav.parentElement?.classList).toContain('lg:grid-cols-12');
    // Absolute hrefs: a bare "#id" resolves against <base href="/"> to the home page.
    const hrefs = Array.from(nav.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      '/account#profile',
      '/account#about-you',
      '/account#your-reviews',
      '/account#delete-account',
    ]);
    for (const href of hrefs) {
      const target = el.querySelector(`#${href!.split('#')[1]}`);
      expect(target, href!).not.toBeNull();
      expect(target?.classList, href!).toContain('scroll-mt-8');
    }
  });

  it('keeps the section order (card, profile, about you, reviews, delete) and caps the inputs', async () => {
    const api = makeApiMock();
    api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'pending' });
    const { el } = await setup(api);
    const order = [
      '[data-testid="onboarding-card"]',
      '#profile',
      '#about-you',
      '#your-reviews',
      '#delete-account',
    ].map((sel) => el.querySelector(sel)!);
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    // About you sits under the display name, inside the Profile panel.
    expect(el.querySelector('#profile')?.contains(el.querySelector('#about-you'))).toBe(true);
    // The controls keep a form measure while the panel takes the column.
    expect(el.querySelector('#account-display-name')?.closest('.max-w-2xl')).not.toBeNull();
  });

  // AECI-1806: each section is the shared card, and the display name is on the field recipe.
  it('draws every section as the shared card and the display name on the field recipe', async () => {
    const api = makeApiMock();
    api.getProfile.mockResolvedValue({ ...PROFILE, onboarding: 'pending' });
    const { el } = await setup(api);
    for (const sel of [
      '[data-testid="onboarding-card"]',
      '#profile',
      '#your-reviews',
      '#delete-account',
    ]) {
      const section = el.querySelector(sel)!;
      expect(section.classList, sel).toContain('aec-card');
      expect(section.classList, sel).toContain('shadow-card');
    }
    expect(el.querySelectorAll('h1').length).toBe(1);
    const input = el.querySelector('#account-display-name')!;
    expect(input.classList).toContain('aec-field-control');
    expect(input.classList).toContain('w-full');
  });

  it('ties the display-name error to its field with the shared error recipe', async () => {
    const { el, fixture } = await setup();
    const input = el.querySelector('#account-display-name') as HTMLInputElement;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    (el.querySelector('#profile form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    fixture.detectChanges();
    const error = el.querySelector('#account-display-name-error')!;
    expect(error.classList).toContain('aec-field-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('account-display-name-error');
  });

  it("puts each review row's date beside its status badge", async () => {
    const { el } = await setup();
    const date = el.querySelector('[data-testid="account-review-date"]')!;
    expect(date.nextElementSibling?.tagName).toBe('AEC-REVIEW-STATUS-BADGE');
    expect(date.textContent).toContain('Submitted');
  });
});
