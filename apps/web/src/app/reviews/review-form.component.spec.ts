import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AccountProfileDetails,
  AccountReview,
  ProductDetail,
  SubmitReviewResponse,
} from '@aeci/shared';

import { AccountApi } from '../account/account-api';
import { AuthService } from '../auth/auth.service';

import { ReviewForm } from './review-form';
import { ReviewsApi } from './reviews-api';

/** Minimal product stub — the form only reads `id`, `name`, `slug`. */
function product(): ProductDetail {
  return {
    id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
    name: 'Acme Build',
    slug: 'acme-build',
  } as unknown as ProductDetail;
}

function mockRoute(p: ProductDetail | null): ActivatedRoute {
  return { snapshot: { data: { product: p } } } as unknown as ActivatedRoute;
}

/** Macrotask boundary — drains the async `validateStandardSchema` resource AND
 *  the `afterNextRender` already-reviewed lookup (mirrors request-form). */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

interface ApiMock {
  submitReview: ReturnType<typeof vi.fn>;
}

function makeApiMock(impl?: () => Promise<SubmitReviewResponse>): ApiMock {
  const ok: SubmitReviewResponse = { id: 'rev-1', status: 'pending', message: 'ok' };
  return { submitReview: vi.fn(impl ?? (async () => ok)) };
}

interface AccountMock {
  findMyReviewForProduct: ReturnType<typeof vi.fn>;
  getProfile: ReturnType<typeof vi.fn>;
}

/** Mock `AccountApi` — the already-reviewed guard resolves to `review`
 *  (default `null` → the form renders normally). `getProfile` feeds the
 *  AECI-1296 pre-fill; `details` defaults to absent, so nothing is filled. */
function makeAccountMock(
  review: AccountReview | null = null,
  details?: Partial<AccountProfileDetails>,
): AccountMock {
  return {
    findMyReviewForProduct: vi.fn(async () => review),
    getProfile: vi.fn(async () => ({
      details: details && {
        company_type: null,
        company_size: null,
        primary_role: null,
        firm_name: null,
        linkedin_url: null,
        audience_ids: [],
        ...details,
      },
    })),
  };
}

interface AuthMock {
  isConfigured: ReturnType<typeof vi.fn>;
  hasSessionCookie: ReturnType<typeof vi.fn>;
}

/** Mock `AuthService` for the post-hydration sign-in gate. Defaults to
 *  `configured: false` so the auth probe is a no-op and the existing suites
 *  behave exactly as before (straight to the already-reviewed check). */
function makeAuthMock(opts: { configured?: boolean; hasCookie?: boolean } = {}): AuthMock {
  return {
    isConfigured: vi.fn(() => opts.configured ?? false),
    hasSessionCookie: vi.fn(() => opts.hasCookie ?? false),
  };
}

const existingReview: AccountReview = {
  id: '00000000-0000-4000-8000-0000000000aa',
  product: { id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', name: 'Acme Build', slug: 'acme-build' },
  rating_overall: 5,
  rating_onboarding: 4,
  title: 'Solid',
  status: 'approved',
  rejection_reason: null,
  created_at: '2026-06-01T00:00:00.000Z',
  updates: [],
};

/** A `HttpErrorResponse` matching the API's `REVIEW_DUPLICATE` 409 envelope. */
function duplicate409(): HttpErrorResponse {
  return new HttpErrorResponse({
    status: 409,
    error: { error: { code: 'REVIEW_DUPLICATE', message: 'dup' }, trace_id: 't' },
  });
}

/** A `HttpErrorResponse` matching the API's `RATE_LIMITED` 429 envelope. */
function rateLimited429(): HttpErrorResponse {
  return new HttpErrorResponse({
    status: 429,
    error: { error: { code: 'RATE_LIMITED', message: 'slow down' }, trace_id: 't' },
  });
}

function setup(
  p: ProductDetail | null = product(),
  api: ApiMock = makeApiMock(),
  account: AccountMock = makeAccountMock(),
  auth: AuthMock = makeAuthMock(),
) {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      { provide: ActivatedRoute, useValue: mockRoute(p) },
      { provide: ReviewsApi, useValue: api },
      { provide: AccountApi, useValue: account },
      { provide: AuthService, useValue: auth },
    ],
  });
  const fixture = TestBed.createComponent(ReviewForm);
  fixture.detectChanges();
  const httpMock = TestBed.inject(HttpTestingController);
  return { fixture, api, account, auth, httpMock, el: fixture.nativeElement as HTMLElement };
}

/** Settle the `afterNextRender` already-reviewed check + re-render, so the form
 *  (gated behind `checkingExisting`) is in the DOM before interacting. */
async function showForm(fixture: ComponentFixture<unknown>): Promise<void> {
  await settle();
  fixture.detectChanges();
}

function setValue(fixture: ComponentFixture<unknown>, selector: string, value: string) {
  const input = (fixture.nativeElement as HTMLElement).querySelector(selector) as
    | HTMLInputElement
    | HTMLTextAreaElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('blur'));
}

/** Click the nth (1-based) option inside the given listbox — drives the Aria
 *  listbox click manager exactly as a pointer would. */
function clickStar(el: HTMLElement, listboxLabelId: string, n: number) {
  const listbox = el.querySelector(`ul[aria-labelledby="${listboxLabelId}"]`) as HTMLElement;
  const option = listbox.querySelectorAll('[role="option"]')[n - 1] as HTMLElement;
  option.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('ReviewForm', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('renders two 5-star listboxes, the text fields, and an enabled submit', async () => {
    const { fixture, el, httpMock } = setup();
    await settle();
    fixture.detectChanges();

    const listboxes = el.querySelectorAll('ul[role="listbox"]');
    // overall + onboarding + would-recommend
    expect(listboxes.length).toBeGreaterThanOrEqual(2);
    const overall = el.querySelector('ul[aria-labelledby="overall-label"]') as HTMLElement;
    const onboarding = el.querySelector('ul[aria-labelledby="onboarding-label"]') as HTMLElement;
    expect(overall.querySelectorAll('[role="option"]').length).toBe(5);
    expect(onboarding.querySelectorAll('[role="option"]').length).toBe(5);
    expect(el.querySelector('#review-title-input')).not.toBeNull();
    expect(el.querySelector('#review-body')).not.toBeNull();

    // AECI-831: submit stays in the tab order while the form is incomplete.
    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    httpMock.verify();
  });

  it('marks the four required controls aria-required (AECI-831)', async () => {
    const { fixture, el, httpMock } = setup();
    await showForm(fixture);
    for (const sel of [
      'ul[aria-labelledby="overall-label"]',
      'ul[aria-labelledby="onboarding-label"]',
      '#review-title-input',
      '#review-body',
    ]) {
      expect(el.querySelector(sel)?.getAttribute('aria-required')).toBe('true');
    }
    expect(el.querySelector('#years-using')?.hasAttribute('aria-required')).toBe(false);
    httpMock.verify();
  });

  it('an empty submit shows the errors and focuses the first rating (AECI-831)', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).not.toHaveBeenCalled();
    expect(el.querySelector('#overall-error')).not.toBeNull();
    expect(el.querySelector('#review-body-error')).not.toBeNull();
    const overall = el.querySelector('ul[aria-labelledby="overall-label"]') as HTMLElement;
    expect(overall.contains(document.activeElement)).toBe(true);
    httpMock.verify();
  });

  it('focuses the headline when only the text fields are missing (AECI-831)', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(el.querySelector('#review-title-input'));
    httpMock.verify();
  });

  it('focuses the years field when it is the only bad answer (AECI-831)', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    setValue(fixture, '#years-using', '99');
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).not.toHaveBeenCalled();
    expect(el.querySelector('#years-using-error')).not.toBeNull();
    expect(document.activeElement).toBe(el.querySelector('#years-using'));
    httpMock.verify();
  });

  it('wires the role-at-company trigger as a closed Aria combobox', async () => {
    // AECI-232: the role popup is positioned via cdkConnectedOverlay (Aria supplies
    // behavior, not the floating layer). We assert the always-rendered trigger's
    // wiring, NOT the opened overlay — matching the repo convention of not opening
    // CDK overlays in unit tests (see user-menu/nav-menu specs). The open→select
    // flow runs manually + in e2e.
    const { fixture, el, httpMock } = setup();
    await settle();
    fixture.detectChanges();

    const trigger = el.querySelector('#role-trigger') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('type')).toBe('button');
    // Aria's ngCombobox applies the combobox role + the collapsed state.
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-labelledby')).toBe('role-label role-trigger');
    // An empty selection shows the placeholder label.
    expect(trigger.textContent).toContain('Select a role');
    // The role listbox is deferred behind the (closed) overlay — absent from the DOM,
    // and distinct from the inline star-rating listboxes (which use aria-labelledby).
    expect(el.querySelector('ul[aria-label="Roles"]')).toBeNull();
    expect(document.querySelector('ul[aria-label="Roles"]')).toBeNull();
    httpMock.verify();
  });

  it('renders the 404 shell when the product is missing (no guard check)', async () => {
    const { fixture, el, account, httpMock } = setup(null);
    await settle();
    fixture.detectChanges();
    expect(el.querySelector('aec-not-found')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
    expect(account.findMyReviewForProduct).not.toHaveBeenCalled();
    httpMock.verify();
  });

  it('discloses the length floors as persistent hint text on the title + body fields', async () => {
    const { fixture, el, httpMock } = setup();
    await showForm(fixture);

    // Both floors are stated before the user can trip them, and each field is
    // described by its hint from first render (the error id joins it on touch).
    expect(el.querySelector('#review-title-hint')?.textContent).toContain(
      'Between 5 and 100 characters',
    );
    expect(el.querySelector('#review-body-hint')?.textContent).toContain(
      'Between 50 and 2,000 characters',
    );
    expect(el.querySelector('#review-title-input')?.getAttribute('aria-describedby')).toBe(
      'review-title-hint',
    );
    expect(el.querySelector('#review-body')?.getAttribute('aria-describedby')).toBe(
      'review-body-hint',
    );
    httpMock.verify();
  });

  it('surfaces a per-field error once the body is touched', async () => {
    const { fixture, el, httpMock } = setup();
    await showForm(fixture);
    const body = el.querySelector('#review-body') as HTMLTextAreaElement;
    body.dispatchEvent(new Event('blur'));
    await settle();
    fixture.detectChanges();

    const error = el.querySelector('#review-body-error');
    expect(error).not.toBeNull();
    expect(error?.getAttribute('role')).toBe('alert');
    httpMock.verify();
  });

  it('names the 2,000-character ceiling when the body is too long (AECI-1256)', async () => {
    const { fixture, el, httpMock } = setup();
    await showForm(fixture);
    setValue(fixture, '#review-body', 'x'.repeat(2001));
    (el.querySelector('#review-body') as HTMLTextAreaElement).dispatchEvent(new Event('blur'));
    await settle();
    fixture.detectChanges();

    const error = el.querySelector('#review-body-error');
    expect(error?.textContent).toContain('Use between 50 and 2,000 characters');
    httpMock.verify();
  });

  it('selecting stars updates the rating and enables a valid submit', async () => {
    const { fixture, el, httpMock } = setup();
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    await settle();
    fixture.detectChanges();

    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    httpMock.verify();
  });

  it('submits a valid review and shows the confirmation panel', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(api.submitReview.mock.calls[0][0]).toMatchObject({
      product_id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      rating_overall: 4,
      rating_onboarding: 5,
      title: 'Solid revit connector',
    });
    expect(el.textContent).toContain('Review received');
    // AECI-829 (WCAG 4.1.3): the focused submit button went with the form, so
    // the confirmation heading takes focus and is announced.
    await fixture.whenStable();
    const heading = el.querySelector('h1');
    expect(heading?.textContent).toContain('Review received');
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(heading);
    httpMock.verify();
  });

  it('includes a trimmed reviewer_firm when the optional field is filled (AECI-284)', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    setValue(fixture, '#reviewer-firm', '  Acme Architects  ');
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(api.submitReview.mock.calls[0][0]).toMatchObject({ reviewer_firm: 'Acme Architects' });
    httpMock.verify();
  });

  it('omits reviewer_firm when the optional firm field is left blank', async () => {
    const api = makeApiMock();
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    setValue(fixture, '#reviewer-firm', '   ');
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(api.submitReview.mock.calls[0][0]).not.toHaveProperty('reviewer_firm');
    httpMock.verify();
  });

  it('shows the generic retryable notice when the API call fails (non-409)', async () => {
    const api = makeApiMock(async () => {
      throw new Error('boom');
    });
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 3);
    clickStar(el, 'onboarding-label', 3);
    setValue(fixture, '#review-title-input', 'Decent but rough');
    setValue(
      fixture,
      '#review-body',
      'The integration works but the onboarding docs were thin and we needed support twice.',
    );
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('Please try again');
    // The generic failure must NOT be mistaken for the duplicate case.
    expect(el.textContent).not.toContain("You've already reviewed this product");
    httpMock.verify();
  });

  it('shows the specific "already reviewed" notice on a REVIEW_DUPLICATE 409', async () => {
    const api = makeApiMock(async () => {
      throw duplicate409();
    });
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 4);
    setValue(fixture, '#review-title-input', 'Tried to review twice');
    setValue(
      fixture,
      '#review-body',
      'I already submitted a review for this product a while ago, this is a second attempt.',
    );
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("You've already reviewed this product");
    // Specific, not the generic retry notice.
    expect(el.textContent).not.toContain('Please try again');
    // It is a notice, not a ValidationError — the submit button stays enabled.
    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    // It links the user to their existing review on /account.
    const link = [...el.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/account');
    expect(link).toBeTruthy();
    httpMock.verify();
  });

  it('says why on a VENDOR_SUSPENDED 403, and does not ask for a retry (AECI-1623)', async () => {
    const api = makeApiMock(async () => {
      throw new HttpErrorResponse({
        status: 403,
        error: { error: { code: 'VENDOR_SUSPENDED', message: 'suspended' }, trace_id: 't' },
      });
    });
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 4);
    setValue(fixture, '#review-title-input', 'A review from a suspended seat');
    setValue(
      fixture,
      '#review-body',
      'This author holds a seat on a suspended vendor, so the API refuses the write.',
    );
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('vendor account is suspended');
    expect(alert?.textContent).not.toContain('try again');
    httpMock.verify();
  });

  it('tells the user to wait on a RATE_LIMITED 429 (AECI-1256)', async () => {
    const api = makeApiMock(async () => {
      throw rateLimited429();
    });
    const { fixture, el, httpMock } = setup(product(), api);
    await showForm(fixture);
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 4);
    setValue(fixture, '#review-title-input', 'Fourth review this hour');
    setValue(
      fixture,
      '#review-body',
      'This is my fourth review in an hour, so the API refuses it with a rate limit.',
    );
    await settle();
    fixture.detectChanges();

    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    fixture.detectChanges();

    expect(api.submitReview).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('Wait a while, then submit again');
    // Not the generic retry notice, and not the duplicate notice.
    expect(el.textContent).not.toContain('Please try again');
    expect(el.textContent).not.toContain("You've already reviewed this product");
    // A notice, not a ValidationError: the submit button stays enabled.
    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    httpMock.verify();
  });

  // ── Already-reviewed guard (AECI-260) ───────────────────────────────────
  it('shows a placeholder, not the form, while the already-reviewed check runs', () => {
    // Synchronous: the async `afterNextRender` lookup has not resolved yet.
    const { el } = setup();
    // The visitor-neutral header is painted, but the form fields are gated.
    expect(el.querySelector('#review-title')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });

  it('renders an already-reviewed panel (with an /account link) instead of the form', async () => {
    const account = makeAccountMock(existingReview);
    const { fixture, el, account: acc } = setup(product(), makeApiMock(), account);
    await showForm(fixture);

    expect(acc.findMyReviewForProduct).toHaveBeenCalledWith('f47ac10b-58cc-4372-a567-0e02b2c3d479');
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain("You've already reviewed this product");
    const link = [...el.querySelectorAll('a')].find((a) => a.getAttribute('href') === '/account');
    expect(link).toBeTruthy();
  });

  it('renders the form when the caller has no existing review', async () => {
    const { fixture, el } = setup(
      product(),
      makeApiMock(),
      makeAccountMock(null),
      makeAuthMock({ configured: true, hasCookie: true }),
    );
    await showForm(fixture);

    expect(el.querySelector('form')).not.toBeNull();
    expect(el.textContent).not.toContain("You've already reviewed this product");
  });

  // ── Sign-in gate ────────────────────────────────────────────────────────
  it('shows the sign-in notice (not the form) when no session cookie is present', async () => {
    const account = makeAccountMock(null);
    const {
      fixture,
      el,
      account: acc,
    } = setup(
      product(),
      makeApiMock(),
      account,
      makeAuthMock({ configured: true, hasCookie: false }),
    );
    await showForm(fixture);

    // No fillable form for a visitor with no session cookie.
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('Sign in to leave a review');
    // The authenticated already-reviewed lookup is never reached.
    expect(acc.findMyReviewForProduct).not.toHaveBeenCalled();
    // The inline sign-in link routes to login carrying the (encoded) return path.
    const signIn = [...el.querySelectorAll('a')].find(
      (a) => a.getAttribute('href') === '/auth/login?return=%2Fproducts%2Facme-build%2Freview',
    );
    expect(signIn).toBeTruthy();
  });

  it('falls through to the form when a session cookie is present (API stays the backstop)', async () => {
    const account = makeAccountMock(null);
    const {
      fixture,
      el,
      account: acc,
    } = setup(
      product(),
      makeApiMock(),
      account,
      makeAuthMock({ configured: true, hasCookie: true }),
    );
    await showForm(fixture);

    // Cookie present → no sign-in gate; the already-reviewed lookup runs and,
    // finding none, the form renders. A stale cookie is the API's 401 to reject.
    expect(acc.findMyReviewForProduct).toHaveBeenCalledTimes(1);
    expect(el.querySelector('form')).not.toBeNull();
    expect(el.textContent).not.toContain('Sign in to leave a review');
  });

  it('falls through to the form when auth is unconfigured (graceful degradation)', async () => {
    const { fixture, el, auth } = setup(
      product(),
      makeApiMock(),
      makeAccountMock(null),
      makeAuthMock({ configured: false }),
    );
    await showForm(fixture);

    // Unconfigured env → never probes the cookie, shows the form (the API's
    // requireAuth 401 stays the backstop).
    expect(auth.hasSessionCookie).not.toHaveBeenCalled();
    expect(el.querySelector('form')).not.toBeNull();
    expect(el.textContent).not.toContain('Sign in to leave a review');
  });

  // ── AECI-1296: pre-fill from the "About you" answers ────────────────────
  it('pre-fills role and firm from the profile, and both stay editable', async () => {
    const api = makeApiMock();
    const account = makeAccountMock(null, { primary_role: 'manager', firm_name: 'Turner Build' });
    const { fixture, el, httpMock } = setup(product(), api, account);
    await showForm(fixture);
    await settle();
    fixture.detectChanges();

    expect(account.getProfile).toHaveBeenCalledTimes(1);
    expect((el.querySelector('#role-trigger') as HTMLElement).textContent).toContain('Manager');
    const firm = el.querySelector('#reviewer-firm') as HTMLInputElement;
    expect(firm.value).toBe('Turner Build');
    expect(firm.disabled).toBe(false);
    expect(firm.readOnly).toBe(false);

    // Editable: the user's own edit is what gets submitted.
    clickStar(el, 'overall-label', 4);
    clickStar(el, 'onboarding-label', 5);
    setValue(fixture, '#review-title-input', 'Solid revit connector');
    setValue(
      fixture,
      '#review-body',
      'We rolled this out across three offices and the sync held up under heavy model loads.',
    );
    setValue(fixture, '#reviewer-firm', 'Acme Architects');
    await settle();
    fixture.detectChanges();
    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();

    expect(api.submitReview.mock.calls[0][0]).toMatchObject({
      role_at_company: 'manager',
      reviewer_firm: 'Acme Architects',
    });
    httpMock.verify();
  });

  it('treats an "I\'d rather not say" role as empty and still fills the firm', async () => {
    const account = makeAccountMock(null, {
      primary_role: 'undisclosed',
      firm_name: 'Turner Build',
    });
    const { fixture, el } = setup(product(), makeApiMock(), account);
    await showForm(fixture);
    await settle();
    fixture.detectChanges();
    const trigger = el.querySelector('#role-trigger') as HTMLElement;
    expect(trigger.textContent).not.toContain('rather not say');
    expect(trigger.querySelector('span')?.getAttribute('style')).toContain('--text-secondary');
    expect((el.querySelector('#reviewer-firm') as HTMLInputElement).value).toBe('Turner Build');
  });

  it('treats a software company role as empty', async () => {
    const account = makeAccountMock(null, { primary_role: 'vendor_sales' });
    const { fixture, el } = setup(product(), makeApiMock(), account);
    await showForm(fixture);
    await settle();
    fixture.detectChanges();
    const trigger = el.querySelector('#role-trigger') as HTMLElement;
    expect(trigger.querySelector('span')?.getAttribute('style')).toContain('--text-secondary');
  });

  it('leaves the fields empty when the profile has no answers or the read fails', async () => {
    const account = makeAccountMock(null);
    account.getProfile.mockRejectedValueOnce(new Error('offline'));
    const { fixture, el } = setup(product(), makeApiMock(), account);
    await showForm(fixture);
    await settle();
    fixture.detectChanges();
    expect((el.querySelector('#reviewer-firm') as HTMLInputElement).value).toBe('');
    expect(el.querySelector('form')).not.toBeNull();
  });

  // AECI-987: the page sits on the 7xl canvas. The form keeps a form measure in
  // columns 1 to 7 and the context rail docks in 9 to 12, from data already loaded.
  describe('canvas and context rail (AECI-987)', () => {
    function withVendor(): ProductDetail {
      return {
        ...product(),
        logo_url: null,
        vendor: { id: 'v1', name: 'Acme Software', slug: 'acme-software', logo_url: null },
      } as unknown as ProductDetail;
    }

    it('uses the 7xl canvas with the form capped and the rail docked from lg', async () => {
      const { fixture, el, httpMock } = setup(withVendor());
      await showForm(fixture);
      const canvas = el.querySelector('[data-testid="page-canvas"]');
      expect(canvas?.classList).toContain('max-w-7xl');
      expect(canvas?.classList).not.toContain('max-w-2xl');
      expect(el.querySelector('form')?.classList).toContain('max-w-2xl');
      const rail = el.querySelector('aside[data-testid="context-rail"]');
      expect(rail?.classList).toContain('lg:col-start-9');
      expect(rail?.classList).toContain('lg:sticky');
      expect(rail?.parentElement?.classList).toContain('lg:grid-cols-12');
      httpMock.verify();
    });

    // AECI-1807: the form is the shared card with the submit in its footer, the h1 takes
    // the global rule, and the field controls take the shared recipe.
    it('draws the form as the shared card under one plain h1, the submit in its footer', async () => {
      const { fixture, el, httpMock } = setup(withVendor());
      await showForm(fixture);
      const form = el.querySelector('form')!;
      expect(form.classList).toContain('aec-card');
      expect(form.classList).toContain('shadow-card');
      const submit = form.querySelector('button[type="submit"]')!;
      expect(submit.parentElement?.classList).toContain('border-t');
      expect(el.querySelectorAll('h1').length).toBe(1);
      expect(el.querySelector('h1')?.className).not.toMatch(/text-\dxl|font-display/);
      for (const id of ['review-title-input', 'review-body', 'reviewer-firm', 'years-using']) {
        expect(el.querySelector(`#${id}`)?.classList).toContain('aec-field-control');
        expect(el.querySelector(`#${id}`)?.classList).toContain('focus-visible:outline-3');
      }
      // The years field keeps its short width; the others fill the column.
      expect(el.querySelector('#years-using')?.classList).toContain('w-28');
      expect(el.querySelector('#years-using')?.classList).not.toContain('w-full');
      expect(el.querySelector('[data-testid="context-rail"] a')?.classList).toContain('min-h-11');
      httpMock.verify();
    });

    // AECI-2330 (ruling 77): the Review Guidelines say submitting is agreement to them and
    // to the Terms, so the footer names and links both beside the button. No tick box.
    it('names and links the Review Guidelines and Terms beside the submit, with no tick box', async () => {
      const { fixture, el } = setup(withVendor());
      await showForm(fixture);
      const submit = el.querySelector('form button[type="submit"]')!;
      const line = el.querySelector<HTMLElement>('[data-testid="review-agreement-line"]')!;
      expect(line).not.toBeNull();
      expect(line.parentElement).toBe(submit.parentElement);
      expect(line.classList).toContain('text-(--text-secondary)');
      // It takes the row's spare width, so the 44px submit never wraps beside it.
      expect(line.classList).toContain('sm:flex-1');
      expect(line.textContent!.replace(/\s+/g, ' ')).toContain(
        'By submitting a review, you agree to our Review Guidelines',
      );
      const links = [...line.querySelectorAll('a')];
      expect(links.map((a) => a.getAttribute('href'))).toEqual([
        '/legal/review-guidelines',
        '/legal/terms',
      ]);
      expect(links.map((a) => a.textContent!.trim())).toEqual([
        'Review Guidelines(opens in a new tab)',
        'Terms of Service(opens in a new tab)',
      ]);
      for (const a of links) {
        expect(a.getAttribute('target')).toBe('_blank');
        expect(a.getAttribute('rel')).toBe('noopener');
        expect(a.querySelector('aec-new-tab-icon')).not.toBeNull();
      }
      expect(el.querySelector('form input[type="checkbox"]')).toBeNull();
    });

    // AECI-1807: "would you recommend" is the segmented control. The chosen segment is
    // solid Forest and carries a tick, so colour is not the only cue.
    it('marks the chosen recommend segment with Forest and a tick', async () => {
      const { fixture, el } = setup(withVendor());
      await showForm(fixture);
      const list = el.querySelector('ul[aria-labelledby="recommend-label"]')!;
      expect(list.classList).toContain('aec-field-control');
      const options = list.querySelectorAll<HTMLElement>('[role="option"]');
      expect(options[0]!.querySelector('aec-icon')).toBeNull();
      options[0]!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(options[0]!.getAttribute('aria-selected')).toBe('true');
      expect(options[0]!.classList).toContain('bg-(--accent-primary)');
      expect(options[0]!.querySelector('aec-icon')).not.toBeNull();
      expect(options[1]!.querySelector('aec-icon')).toBeNull();
      expect(options[1]!.classList).not.toContain('bg-(--accent-primary)');
    });

    it('names the product and vendor, says what happens next, and links the guide', async () => {
      const { fixture, el } = setup(withVendor());
      await showForm(fixture);
      const rail = el.querySelector('[data-testid="context-rail"]')!;
      expect(rail.textContent).toContain('Acme Build');
      expect(rail.textContent).toContain('By Acme Software');
      expect(rail.textContent).toContain('A person checks every review');
      const link = rail.querySelector('a');
      expect(link?.getAttribute('href')).toBe('/docs/reviewers/writing-a-review');
      expect(link?.getAttribute('target')).toBe('_blank');
    });

    // AECI-1769: the rail is not the product's own page and carries no "not affiliated"
    // note, so an unclaimed product shows its initial tile (counsel's ruling 9).
    it.each([
      ['unclaimed', 0],
      ['claimed', 1],
    ] as const)('shows a %s product logo in the rail %i time(s)', async (claim, imgs) => {
      const p = {
        ...withVendor(),
        logo_url: 'https://cdn.example.com/acme-build.png',
        claim_status: claim,
      } as unknown as ProductDetail;
      const { fixture, el } = setup(p);
      await showForm(fixture);
      const mark = el.querySelector('[data-testid="context-rail"] aec-logo-or-initial')!;
      expect(mark.querySelectorAll('img')).toHaveLength(imgs);
      if (imgs === 0)
        expect(mark.querySelector('span[aria-hidden]')?.textContent?.trim()).toBe('A');
    });

    it('sits between the header and the form in source order (the single-column order)', async () => {
      const { fixture, el } = setup(withVendor());
      await showForm(fixture);
      const h1 = el.querySelector('h1')!;
      const rail = el.querySelector('[data-testid="context-rail"]')!;
      const form = el.querySelector('form')!;
      expect(h1.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rail.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('keeps the rail on the sign-in notice state', async () => {
      const { fixture, el } = setup(
        withVendor(),
        makeApiMock(),
        makeAccountMock(null),
        makeAuthMock({ configured: true, hasCookie: false }),
      );
      await showForm(fixture);
      expect(el.querySelector('form')).toBeNull();
      expect(el.querySelector('[data-testid="context-rail"]')).not.toBeNull();
    });
  });
});
