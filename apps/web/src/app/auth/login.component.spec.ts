import { provideZonelessChangeDetection, type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { SIGN_IN_TERMS_LINE } from '@aeci/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';
import { LAST_SIGN_IN_METHOD_KEY } from './last-sign-in-method';
import { LoginPage } from './login';

function mockRoute(returnParam: string | null, errorParam: string | null = null): ActivatedRoute {
  return {
    snapshot: {
      queryParamMap: convertToParamMap({
        ...(returnParam === null ? {} : { return: returnParam }),
        ...(errorParam === null ? {} : { error: errorParam }),
      }),
    },
  } as unknown as ActivatedRoute;
}

/** Macrotask boundary — drains the async `validateStandardSchema` validation
 *  resource (mirrors the request-form harness `settle()`). */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

interface AuthMock {
  isConfigured: ReturnType<typeof vi.fn>;
  hasSessionCookie: ReturnType<typeof vi.fn>;
  sessionSnapshot: ReturnType<typeof vi.fn>;
  sendMagicLink: ReturnType<typeof vi.fn>;
  signInWithProvider: ReturnType<typeof vi.fn>;
}

/**
 * `cookie` / `signedIn` drive the AECI-954 silent resume: the synchronous
 * presence check, then the async probe that reports whether a session survived
 * the refresh. Both default to "no session", which is the state every pre-954
 * test assumed, so the resume never fires unless a test asks for it.
 */
function makeAuthMock(
  configured = true,
  opts: { cookie?: boolean; signedIn?: boolean } = {},
): AuthMock {
  return {
    isConfigured: vi.fn(() => configured),
    hasSessionCookie: vi.fn(() => opts.cookie ?? false),
    sessionSnapshot: vi.fn(async () => ({
      signedIn: opts.signedIn ?? false,
      email: null,
      userId: null,
      avatarUrl: null,
      fullName: null,
    })),
    sendMagicLink: vi.fn(async () => undefined),
    signInWithProvider: vi.fn(async () => undefined),
  };
}

async function setup(
  opts: {
    returnParam?: string | null;
    errorParam?: string | null;
    configured?: boolean;
    cookie?: boolean;
    signedIn?: boolean;
  } = {},
) {
  const auth = makeAuthMock(opts.configured ?? true, {
    cookie: opts.cookie,
    signedIn: opts.signedIn,
  });
  const navigateByUrl = vi.fn(async () => true);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      {
        provide: ActivatedRoute,
        useValue: mockRoute(opts.returnParam ?? null, opts.errorParam ?? null),
      },
      { provide: AuthService, useValue: auth },
    ],
  });
  // Stubbed rather than routed: the resume's contract is "which URL did it ask
  // for", and a real navigation here would need every return target registered.
  const router = TestBed.inject(Router);
  vi.spyOn(router, 'navigateByUrl').mockImplementation(
    navigateByUrl as unknown as Router['navigateByUrl'],
  );
  const fixture = TestBed.createComponent(LoginPage);
  fixture.detectChanges();
  // Drain afterNextRender (the isConfigured probe) and then the resume, which
  // settles a few microtasks later than `whenStable()` resolves.
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, auth, navigateByUrl, el: fixture.nativeElement as HTMLElement };
}

function typeEmail(fixture: ComponentFixture<unknown>, value: string) {
  const input = (fixture.nativeElement as HTMLElement).querySelector(
    '#login-email',
  ) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('blur'));
}

async function submitForm(fixture: ComponentFixture<unknown>) {
  const form = (fixture.nativeElement as HTMLElement).querySelector('form') as HTMLFormElement;
  form.dispatchEvent(new Event('submit'));
  await settle();
  fixture.detectChanges();
}

describe('LoginPage', () => {
  beforeEach(() => TestBed.resetTestingModule());

  // AECI-1637 (ruling of 2026-11-13): signing in is the acceptance.
  it('shows the Terms line beside the sign-in buttons, linking both documents', async () => {
    const { el } = await setup();
    const line = el.querySelector('[data-testid="login-terms-line"]');
    expect(line).not.toBeNull();
    // The exact text the API stores with each acceptance.
    expect(line!.textContent!.replace(/\s+/g, ' ').trim()).toBe(SIGN_IN_TERMS_LINE);
    const links = Array.from(line!.querySelectorAll('a')).map((a) => ({
      text: a.textContent?.trim(),
      href: a.getAttribute('href'),
    }));
    expect(links).toEqual([
      { text: 'Terms of Service', href: '/legal/terms' },
      { text: 'Privacy Policy', href: '/legal/privacy' },
    ]);
    // Below both sign-in buttons.
    const form = el.querySelector('form')!;
    expect(form.compareDocumentPosition(line!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // AECI-1805: a focused flow. Every state sits in one shared card in a narrow column.
  it('puts the form, the sign-in buttons and the Terms line in one shared card', async () => {
    const { el } = await setup();
    const section = el.querySelector('section')!;
    expect(section.classList).toContain('max-w-md');
    expect(section.classList).toContain('mx-auto');
    const cards = el.querySelectorAll('.aec-card');
    expect(cards.length).toBe(1);
    const card = cards[0];
    expect(card.classList).toContain('shadow-card');
    for (const sel of ['h1', 'form', '[data-testid="login-terms-line"]', 'button[type="button"]']) {
      expect(card.contains(el.querySelector(sel)), sel).toBe(true);
    }
    expect(el.querySelectorAll('h1').length).toBe(1);
    // The brand mark takes its Clay from the token, not a hex fill.
    expect(el.querySelector('[fill="#E89668"]')).toBeNull();
  });

  it('keeps the "Check your email" message in the same card', async () => {
    const { fixture, el } = await setup();
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);
    const card = el.querySelector('.aec-card')!;
    expect(card.querySelector('h1')?.textContent).toContain('Check your email');
  });

  it('shows the Terms line even when sign-in is unavailable', async () => {
    const { el } = await setup({ configured: false });
    expect(el.querySelector('[data-testid="login-terms-line"]')).not.toBeNull();
  });

  it('renders a labeled email input and the provider buttons', async () => {
    const { el } = await setup();
    const label = el.querySelector('label[for="login-email"]');
    expect(label, 'a real <label for="login-email"> must exist').not.toBeNull();
    // AECI-2003: the Label role, 13px at 600 in secondary ink, not a 14px hand copy.
    expect(label!.classList).toContain('text-t-13');
    expect(label!.classList).toContain('text-(--text-secondary)');
    expect(label!.classList).not.toContain('text-t-14');
    expect(el.querySelector('#login-email')).not.toBeNull();
    expect(el.textContent).toContain('Sign in with Google');
    expect(el.querySelector('button[type="submit"]')?.textContent).toContain(
      'Email me a sign-in link',
    );
  });

  it('marks the Google logo decorative so the button keeps a single accessible name', async () => {
    const { el } = await setup();
    const google = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    const logo = google.querySelector('svg');
    expect(logo, 'the Google "G" mark must render inside the button').not.toBeNull();
    expect(logo?.getAttribute('aria-hidden')).toBe('true');
    // The four brand fills are fixed — recoloring the mark to `currentColor`
    // would violate the Sign in with Google branding guidelines.
    expect([...google.querySelectorAll('svg path')].map((p) => p.getAttribute('fill'))).toEqual([
      '#EA4335',
      '#4285F4',
      '#FBBC05',
      '#34A853',
    ]);
  });

  it('keeps submit enabled while the email is invalid, then shows the error and focuses the field (AECI-831)', async () => {
    const { fixture, el, auth } = await setup();
    typeEmail(fixture, 'not-an-email');
    await settle();
    fixture.detectChanges();

    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    await submitForm(fixture);
    fixture.detectChanges();
    expect(auth.sendMagicLink).not.toHaveBeenCalled();
    expect(el.querySelector('#login-email-error')?.textContent).toContain('Enter a valid email');
    expect(document.activeElement).toBe(el.querySelector('#login-email'));
  });

  // AECI-831 A6, moved from `auth-login.spec.ts` (AECI-2027): with an empty email the
  // submit stays in the tab order, and pressing it shows the error and focuses the field.
  it('keeps submit enabled with an empty email, then pressing it shows the error and focuses the field', async () => {
    const { fixture, el, auth } = await setup();

    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    // What a screen reader reads is the description at the moment focus lands.
    let describedAtFocus: string | null = null;
    el.addEventListener('focusin', (e) => {
      describedAtFocus = (e.target as HTMLElement).getAttribute('aria-describedby');
    });

    button.click();
    await settle();
    fixture.detectChanges();
    expect(describedAtFocus).toBe('login-email-error');
    expect(auth.sendMagicLink).not.toHaveBeenCalled();
    expect(el.querySelector('#login-email-error')).not.toBeNull();
    expect(document.activeElement).toBe(el.querySelector('#login-email'));
    // AECI-1859: focus lands once the error is wired, so the focus reads it.
    expect(document.activeElement?.getAttribute('aria-describedby')).toBe('login-email-error');
    expect(el.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  // AECI-2196: a press on submit blurs the field first. An error drawn on that blur moved
  // the button before the release, and the first click was lost.
  it('shows no email error on blur, only from the first submit', async () => {
    const { fixture, el } = await setup();
    typeEmail(fixture, 'nope');
    await settle();
    fixture.detectChanges();
    expect(el.querySelector('#login-email-error')).toBeNull();
    expect(el.querySelector('#login-email')?.getAttribute('aria-invalid')).toBeNull();

    await submitForm(fixture);
    fixture.detectChanges();
    expect(el.querySelector('#login-email')?.getAttribute('aria-invalid')).toBe('true');
    const error = el.querySelector('#login-email-error');
    expect(error).not.toBeNull();
    // AECI-1859: a field error is not an alert. The field's description reads it.
    expect(error?.getAttribute('role')).toBeNull();
    expect(el.querySelector('#login-email')?.getAttribute('aria-describedby')).toBe(
      'login-email-error',
    );
  });

  it('sends the magic link with the validated return path and shows the confirmation', async () => {
    const { fixture, el, auth } = await setup({ returnParam: '/products/procore' });
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);

    expect(auth.sendMagicLink).toHaveBeenCalledTimes(1);
    expect(auth.sendMagicLink).toHaveBeenCalledWith('pm@example.com', '/products/procore');
    expect(el.textContent).toContain('Check your email');
    expect(el.textContent).toContain('pm@example.com');
  });

  // AECI-829 (WCAG 4.1.3): the swap destroys the focused submit button, so the
  // confirmation heading must take focus or the screen reader announces nothing.
  it('moves focus to the "Check your email" heading after the swap', async () => {
    const { fixture, el } = await setup();
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);
    await fixture.whenStable();

    const heading = el.querySelector('h1');
    expect(heading?.textContent).toContain('Check your email');
    expect(heading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(heading);
  });

  it('returns focus to the email field after "Use a different email"', async () => {
    const { fixture, el } = await setup();
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);

    const reset = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.includes('Use a different email'),
    ) as HTMLButtonElement;
    reset.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(document.activeElement).toBe(el.querySelector('#login-email'));
  });

  it('collapses a hostile return param to / before it reaches the service', async () => {
    const { fixture, auth } = await setup({ returnParam: '//evil.example' });
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);

    expect(auth.sendMagicLink).toHaveBeenCalledWith('pm@example.com', '/');
  });

  it('threads the validated return path into the Google flow', async () => {
    const { el, auth } = await setup({ returnParam: '/vendors/acme' });
    const google = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    google.click();
    await settle();

    expect(auth.signInWithProvider).toHaveBeenCalledTimes(1);
    expect(auth.signInWithProvider).toHaveBeenCalledWith('google', '/vendors/acme');
  });

  it('shows the retryable error notice when the magic link fails', async () => {
    const { fixture, el, auth } = await setup();
    auth.sendMagicLink.mockRejectedValueOnce(new Error('boom'));
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);

    const notice = el.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain('Something went wrong');
    // The submit button must stay enabled so the user can retry.
    const button = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it('explains a profile_unavailable bounce from the callback and keeps sign-in usable (AECI-770)', async () => {
    const { el } = await setup({ errorParam: 'profile_unavailable' });
    const notice = el.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain("couldn't finish setting up your account");
    const google = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    expect(google.disabled).toBe(false);
  });

  it('shows no profile notice for other callback error codes', async () => {
    const { el } = await setup({ errorParam: 'link_invalid' });
    expect(el.textContent).not.toContain("couldn't finish setting up your account");
  });

  // AECI-1100: every code `/auth/callback` emits renders its own notice.
  it('explains an expired or reused link (link_invalid) and invites a new one', async () => {
    const { el } = await setup({ errorParam: 'link_invalid' });
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('may have expired or already been used');
    expect(alerts[0].textContent).toContain('Request a new one');
    const submitBtn = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn).not.toBeNull();
  });

  it('tells the visitor to retry when the callback had no code (missing_code)', async () => {
    const { el } = await setup({ errorParam: 'missing_code' });
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain("couldn't finish signing you in");
  });

  it('says sign-in is unavailable when the server had no config (auth_not_configured)', async () => {
    const { el } = await setup({ errorParam: 'auth_not_configured' });
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('Sign-in is temporarily unavailable');
  });

  it('shows the unavailable copy once when the browser is also unconfigured', async () => {
    const { el } = await setup({ errorParam: 'auth_not_configured', configured: false });
    const matches = (el.textContent ?? '').split('Sign-in is temporarily unavailable').length - 1;
    expect(matches).toBe(1);
  });

  it('renders nothing for an unknown ?error= value and never echoes it', async () => {
    const { el } = await setup({ errorParam: '<b>pwned</b>' });
    expect(el.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(el.textContent).not.toContain('pwned');
  });

  it('renders the unavailable notice with disabled actions when unconfigured', async () => {
    const { el } = await setup({ configured: false });
    expect(el.textContent).toContain('Sign-in is temporarily unavailable');
    const submitBtn = el.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    const google = [...el.querySelectorAll('button[type="button"]')].find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    expect(google.disabled).toBe(true);
  });
});

/** The three provider buttons, in DOM order. */
function providerButtons(el: HTMLElement): HTMLButtonElement[] {
  return [...el.querySelectorAll<HTMLButtonElement>('button[type="button"]')].filter((b) =>
    /Sign in with|Redirecting to/.test(b.textContent ?? ''),
  );
}

function buttonByLabel(el: HTMLElement, label: string): HTMLButtonElement {
  const button = providerButtons(el).find((b) => b.textContent?.includes(label));
  if (!button) throw new Error(`no button labelled ${label}`);
  return button;
}

// AECI-2251 / AECI-2252: Microsoft, LinkedIn, Google, then the email form (ruling D2).
describe('LoginPage — sign-in providers', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.removeItem(LAST_SIGN_IN_METHOD_KEY);
  });

  it('orders the buttons Microsoft, LinkedIn, Google, above the email form', async () => {
    const { el } = await setup();
    const labels = providerButtons(el).map((b) => b.textContent!.replace(/\s+/g, ' ').trim());
    expect(labels).toEqual([
      'Sign in with Microsoft',
      'Sign in with LinkedIn',
      'Sign in with Google',
    ]);
    const form = el.querySelector('form')!;
    for (const button of providerButtons(el)) {
      expect(button.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('names all three providers in the subtitle', async () => {
    const { el } = await setup();
    expect(el.textContent?.replace(/\s+/g, ' ')).toContain(
      "No password needed. Sign in with Microsoft, LinkedIn or Google, or we'll email you a link.",
    );
  });

  it('gives every button the same recipe as the Google button', async () => {
    const { el } = await setup();
    const classes = providerButtons(el).map((b) => b.className);
    expect(new Set(classes).size).toBe(1);
    for (const button of providerButtons(el)) {
      expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
      expect(button.querySelector('span')?.classList).toContain('whitespace-nowrap');
    }
  });

  it("keeps Microsoft's four fixed logo colours", async () => {
    const { el } = await setup();
    const fills = [...buttonByLabel(el, 'Sign in with Microsoft').querySelectorAll('svg rect')].map(
      (r) => r.getAttribute('fill'),
    );
    expect(fills).toEqual(['#F25022', '#7FBA00', '#00A4EF', '#FFB900']);
  });

  it('keeps LinkedIn Blue on the "in" mark', async () => {
    const { el } = await setup();
    const path = buttonByLabel(el, 'Sign in with LinkedIn').querySelector('svg path');
    expect(path?.getAttribute('fill')).toBe('#0A66C2');
  });

  for (const [label, provider] of [
    ['Sign in with Microsoft', 'azure'],
    ['Sign in with LinkedIn', 'linkedin_oidc'],
    ['Sign in with Google', 'google'],
  ] as const) {
    it(`starts the ${provider} flow from "${label}" with the validated return path`, async () => {
      const { el, auth } = await setup({ returnParam: '/vendors/acme' });
      buttonByLabel(el, label).click();
      await settle();
      expect(auth.signInWithProvider).toHaveBeenCalledTimes(1);
      expect(auth.signInWithProvider).toHaveBeenCalledWith(provider, '/vendors/acme');
    });
  }

  it('disables all three buttons while one redirect is in flight', async () => {
    const { fixture, el, auth } = await setup();
    // A redirect that never resolves: the browser is navigating away.
    auth.signInWithProvider.mockImplementationOnce(() => new Promise<void>(() => undefined));
    buttonByLabel(el, 'Sign in with LinkedIn').click();
    await settle();
    fixture.detectChanges();
    const buttons = providerButtons(el);
    expect(buttons.map((b) => b.disabled)).toEqual([true, true, true]);
    expect(buttons[1].textContent).toContain('Redirecting to LinkedIn…');
    expect(buttons[0].textContent).toContain('Sign in with Microsoft');
    buttons[0].click();
    await settle();
    expect(auth.signInWithProvider).toHaveBeenCalledTimes(1);
  });

  it('re-enables the buttons and shows the retry notice when a redirect fails to start', async () => {
    const { fixture, el, auth } = await setup();
    auth.signInWithProvider.mockRejectedValueOnce(new Error('boom'));
    buttonByLabel(el, 'Sign in with Microsoft').click();
    await settle();
    fixture.detectChanges();
    expect(providerButtons(el).map((b) => b.disabled)).toEqual([false, false, false]);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong');
  });

  it('explains a failed provider sign-in (provider_failed)', async () => {
    const { el } = await setup({ errorParam: 'provider_failed' });
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent!.replace(/\s+/g, ' ').trim()).toBe(
      "Sign-in didn't go through. You may have cancelled it, or your account didn't share an email address with us. Try again, or choose another option.",
    );
    expect(providerButtons(el).every((b) => !b.disabled)).toBe(true);
  });

  for (const [method, label] of [
    ['microsoft', 'Sign in with Microsoft'],
    ['linkedin', 'Sign in with LinkedIn'],
    ['google', 'Sign in with Google'],
  ] as const) {
    it(`marks "${label}" as Last used for ${method}`, async () => {
      localStorage.setItem(LAST_SIGN_IN_METHOD_KEY, method);
      const { el } = await setup();
      expect(el.querySelectorAll('#login-last-used')).toHaveLength(1);
      for (const button of providerButtons(el)) {
        expect(button.getAttribute('aria-describedby')).toBe(
          button.textContent?.includes(label) ? 'login-last-used' : null,
        );
      }
      expect(el.querySelector('button[type="submit"]')?.hasAttribute('aria-describedby')).toBe(
        false,
      );
    });
  }

  for (const [label, method] of [
    ['Sign in with Microsoft', 'microsoft'],
    ['Sign in with LinkedIn', 'linkedin'],
  ] as const) {
    it(`remembers ${method} when its flow starts`, async () => {
      const { el } = await setup();
      buttonByLabel(el, label).click();
      await settle();
      expect(localStorage.getItem(LAST_SIGN_IN_METHOD_KEY)).toBe(method);
    });
  }
});

describe('LoginPage — "Last used" badge', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.removeItem(LAST_SIGN_IN_METHOD_KEY);
  });

  it('shows no badge for a first visit', async () => {
    const { el } = await setup();
    expect(el.querySelector('#login-last-used')).toBeNull();
  });

  it('marks Google and describes the Google button with the badge', async () => {
    localStorage.setItem(LAST_SIGN_IN_METHOD_KEY, 'google');
    const { el } = await setup();
    const badge = el.querySelector('#login-last-used');
    expect(badge?.textContent?.trim()).toBe('Last used');
    const google = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with Google'),
    );
    expect(google?.getAttribute('aria-describedby')).toBe('login-last-used');
    expect(el.querySelector('button[type="submit"]')?.hasAttribute('aria-describedby')).toBe(false);
  });

  it('marks the email button when the emailed link was used last', async () => {
    localStorage.setItem(LAST_SIGN_IN_METHOD_KEY, 'email');
    const { el } = await setup();
    expect(el.querySelectorAll('#login-last-used')).toHaveLength(1);
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-describedby')).toBe(
      'login-last-used',
    );
  });

  it('ignores an unknown stored value', async () => {
    localStorage.setItem(LAST_SIGN_IN_METHOD_KEY, '<script>');
    const { el } = await setup();
    expect(el.querySelector('#login-last-used')).toBeNull();
  });

  it('remembers Google when the Google flow starts', async () => {
    const { el } = await setup();
    const google = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    google.click();
    await settle();
    expect(localStorage.getItem(LAST_SIGN_IN_METHOD_KEY)).toBe('google');
  });

  it('remembers the emailed link only after it was sent', async () => {
    const { fixture } = await setup();
    typeEmail(fixture, 'pm@example.com');
    await settle();
    fixture.detectChanges();
    await submitForm(fixture);
    expect(localStorage.getItem(LAST_SIGN_IN_METHOD_KEY)).toBe('email');
  });
});

/**
 * AECI-954 — the silent resume. A vendor or operator whose access token aged out
 * is bounced here by the `/vendor` and `/admin` gates, but the refresh token in
 * the same cookie is usually still good, so the page trades it for a fresh
 * session and sends them back rather than asking for a magic link they do not
 * need.
 *
 * The four cases below are the whole contract: it fires only with a `?return=`
 * path AND a cookie, it shows the restoring panel instead of the form while it
 * probes, it navigates on a live session, and it falls back to the form on a
 * dead one.
 */
describe('LoginPage — silent resume', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('navigates to the return path when the session survives the refresh', async () => {
    const { el, navigateByUrl } = await setup({
      returnParam: '/vendor/summit-bim/overview',
      cookie: true,
      signedIn: true,
    });

    expect(navigateByUrl).toHaveBeenCalledWith('/vendor/summit-bim/overview');
    // The panel stays up through the navigation so the form never flashes behind
    // the outgoing view.
    expect(el.textContent).toContain('Restoring your session');
    expect(el.querySelector('#login-email')).toBeNull();
  });

  it('falls back to the sign-in form when the session is genuinely gone', async () => {
    const { el, auth, navigateByUrl } = await setup({
      returnParam: '/vendor/summit-bim/overview',
      cookie: true,
      signedIn: false,
    });

    expect(auth.sessionSnapshot).toHaveBeenCalled();
    expect(navigateByUrl).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain('Restoring your session');
    expect(el.querySelector('#login-email')).not.toBeNull();
  });

  it('never probes without a session cookie', async () => {
    const { el, auth, navigateByUrl } = await setup({
      returnParam: '/vendor/summit-bim/overview',
      cookie: false,
    });

    expect(auth.sessionSnapshot).not.toHaveBeenCalled();
    expect(navigateByUrl).not.toHaveBeenCalled();
    expect(el.querySelector('#login-email')).not.toBeNull();
  });

  it('never probes on a deliberate visit to bare /auth/login', async () => {
    // A signed-in visitor who clicks "Sign in" gets the form, not a bounce: with
    // no `?return=` there is nowhere to send them.
    const { el, auth } = await setup({ returnParam: null, cookie: true, signedIn: true });

    expect(auth.sessionSnapshot).not.toHaveBeenCalled();
    expect(el.querySelector('#login-email')).not.toBeNull();
  });
});

/**
 * AECI-1858 (WCAG 4.1.3): a live region inserted with its text already in place is
 * not announced. Each status region here is mounted, empty, before its state
 * changes, and the change only swaps the text of the node that was already there.
 */
describe('LoginPage — status regions stay mounted (AECI-1858)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  type Signals = { resuming: WritableSignal<boolean>; unavailable: WritableSignal<boolean> };
  const signals = (fixture: ComponentFixture<unknown>) =>
    fixture.componentInstance as unknown as Signals;

  it('fills the existing resume region when the resume starts', async () => {
    const { fixture, el } = await setup({ returnParam: '/vendor/summit-bim/overview' });
    const region = el.querySelector('[data-testid="login-resume-status"]');
    expect(region?.getAttribute('role')).toBe('status');
    expect(region?.textContent?.trim()).toBe('');

    signals(fixture).resuming.set(true);
    fixture.detectChanges();

    const after = el.querySelector('[data-testid="login-resume-status"]');
    expect(after).toBe(region);
    expect(after?.textContent?.trim()).toBe("One moment. We're picking up where you left off.");
    // The visible sentence is hidden from assistive tech, so it is not read twice.
    const visible = [...el.querySelectorAll('[aria-hidden="true"]')].find((p) =>
      p.textContent?.includes('One moment.'),
    );
    expect(visible).toBeDefined();
    expect(el.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it('empties the resume region again when the resume falls back to the form', async () => {
    const { el } = await setup({
      returnParam: '/vendor/summit-bim/overview',
      cookie: true,
      signedIn: false,
    });
    expect(el.querySelector('[data-testid="login-resume-status"]')?.textContent?.trim()).toBe('');
  });

  it('fills the existing unavailable region when the browser finds no config', async () => {
    const { fixture, el } = await setup();
    const region = el.querySelector('[data-testid="login-unavailable"]');
    expect(region?.getAttribute('role')).toBe('status');
    expect(region?.classList.contains('sr-only')).toBe(true);
    expect(region?.textContent?.trim()).toBe('');

    signals(fixture).unavailable.set(true);
    fixture.detectChanges();

    const after = el.querySelector('[data-testid="login-unavailable"]');
    expect(after).toBe(region);
    expect(after?.classList.contains('sr-only')).toBe(false);
    expect(after?.textContent?.trim()).toBe(
      'Sign-in is temporarily unavailable. Please try again later.',
    );
  });
});
