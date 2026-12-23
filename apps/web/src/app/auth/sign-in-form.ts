import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormField, form, submit, validateStandardSchema } from '@angular/forms/signals';
import { RouterLink } from '@angular/router';

import { z } from 'zod';

import { AuthService, OAUTH_METHOD, type OAuthProvider } from './auth.service';
import {
  type SignInMethod,
  readLastSignInMethod,
  writeLastSignInMethod,
} from './last-sign-in-method';
import { safeReturnPath } from './return-path';
import { isReplayedEvent } from '../core/event-replay';
import { AecButton } from '../shared/button/button';
import { AecEarlyInput } from '../shared/form-field/early-input';
import { FIELD_ERROR_CLASS, FIELD_LABEL_CLASS } from '../shared/form-field/form-field-classes';

/**
 * Magic-link model schema, local to the auth folder: there is no API endpoint
 * behind this form (the browser talks to Supabase directly), so no
 * `@aeci/shared` round-trip is required. Messages are never rendered — the
 * template owns user-facing copy via `i18n`/`$localize` (ADR 0009: Zod =
 * logic, `$localize` = presentation).
 */
const MagicLinkSchema = z.object({
  email: z.string().trim().min(1, 'Your email is required.').email('Enter a valid email address.'),
});

/**
 * `aec-sign-in-form` (AECI-2477): the four ways in and the Terms line, shared by
 * `/auth/login` and the sign-in dialog. Microsoft, LinkedIn and Google OAuth
 * (AECI-2251 / AECI-2252) and the emailed magic link (AECI-194), all redirecting
 * through `/auth/callback?return=<path>`. One template, so the dialog's Terms line
 * is the page's Terms line word for word (`docs/AUTH_AND_RLS.md` §3.1b).
 *
 * The host owns everything around it: the heading, the callback-error notices,
 * the "temporarily unavailable" notice and the "Check your email" panel. On a sent
 * link the form emits `sent` with the address, and the host swaps in its panel.
 *
 * `returnPath` is narrowed again here by `safeReturnPath`, so a host can never hand
 * an off-site path to the auth flows.
 *
 * ── THE TERMS LINE (AECI-1637) ──────────────────────────────────────────────
 * Signing in is the acceptance (ruling of 2026-11-13). One line under the sign-in
 * buttons says so and links the Terms of Service and the Privacy Policy. The
 * sign-in itself is the act: `/auth/callback` calls the profile ensure, which
 * records the Terms version in force with the line's text (`SIGN_IN_TERMS_LINE`).
 * The line is static, so the form stays visitor-neutral.
 */
@Component({
  selector: 'aec-sign-in-form',
  imports: [AecButton, FormField, AecEarlyInput, NgTemplateOutlet, RouterLink],
  host: { class: 'block' },
  templateUrl: './sign-in-form.html',
})
export class SignInForm {
  /** A field's inline error: the shared recipe (AECI-1984). */
  protected readonly errorClass = FIELD_ERROR_CLASS;
  /** The Label role, as every public field label (AECI-2003). */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  private readonly auth = inject(AuthService);
  private readonly injector = inject(Injector);

  /** Where the visitor goes after signing in. Narrowed to a same-origin path. */
  readonly returnPath = input('/', { transform: (raw: string) => safeReturnPath(raw) });
  /** True once the host knows the public Supabase config is absent. */
  readonly unavailable = input(false);
  /** Prefix for every element id, unique per instance on a page. */
  readonly idPrefix = input('sign-in');
  /** The email field's starting value, such as the address before "Use a different email". */
  readonly initialEmail = input('');

  /** A magic link was sent to this address. */
  readonly sent = output<string>();
  /** A sign-in method started: an OAuth redirect or a sent link. */
  readonly started = output<SignInMethod>();

  protected readonly ids = computed(() => {
    const p = this.idPrefix();
    return { email: `${p}-email`, emailError: `${p}-email-error`, lastUsed: `${p}-last-used` };
  });

  private readonly emailInput = viewChild<ElementRef<HTMLInputElement>>('emailInput');

  /** True when the last attempt (either flow) failed. Surfaced as a
   *  non-blocking notice so the user can retry (same pattern as
   *  `RequestForm.submitFailed`). */
  protected readonly submitFailed = signal(false);

  /**
   * False until the browser has hydrated. The email submit stays disabled until
   * then. Event replay only queues an early event for later. It never cancels
   * the native action, so a click on the SSR HTML would still run the native form
   * submit and drop `?next=` (AECI-831, AECI-1655). The form also declares
   * `method="dialog"` (AECI-1919), so that native submit now does nothing, and this
   * gate stays as the second layer.
   */
  protected readonly hydrated = signal(false);

  /**
   * The method this browser started last, for the "Last used" badge. Read after
   * render only, so SSR paints no badge and the HTML stays visitor-neutral.
   */
  protected readonly lastMethod = signal<SignInMethod | null>(null);

  /**
   * The OAuth provider whose redirect is in flight, or `null`. One signal for all
   * three buttons: every one disables while any redirect is pending, so a second
   * click cannot start a competing flow. The pending button shows "Redirecting…".
   */
  protected readonly oauthPending = signal<OAuthProvider | null>(null);

  private readonly model = signal({ email: '' });

  protected readonly form = form(this.model, (p) => {
    validateStandardSchema(p, MagicLinkSchema);
  });

  /** Set by the first submit, and never cleared: from then on the error follows the typing. */
  private readonly submitAttempted = signal(false);

  /**
   * The email's inline error waits for a submit. It does not show on blur (AECI-2196).
   * The error sits above the submit button, and a press on the button blurs the field
   * first. An error drawn on that blur moved the button about 29px between the press
   * and the release, so the release missed it and the first click was lost.
   */
  protected readonly emailErrorShown = computed(
    () => this.submitAttempted() && Boolean(this.form.email().getError('standardSchema')),
  );

  constructor() {
    afterNextRender(() => {
      this.hydrated.set(true);
      this.lastMethod.set(readLastSignInMethod());
      const initial = this.initialEmail();
      if (initial) this.model.set({ email: initial });
    });
  }

  /** Focus the email field, for a host returning from its "Check your email" panel. */
  focusEmail(): void {
    this.emailInput()?.nativeElement.focus();
  }

  /** The form's submit. Drops a replayed early submit. The form is `method="dialog"`,
   *  so the native submit did nothing (AECI-1919, `core/event-replay.ts`). */
  protected onFormSubmit(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    void this.onSubmit();
  }

  protected async onSubmit(): Promise<void> {
    if (this.unavailable() || this.form().submitting()) return;
    this.submitFailed.set(false);
    // Submit stays enabled while the email is bad (DESIGN.md "Submit stays
    // enabled", AECI-831). The attempt renders the field's error, and
    // `onInvalid` moves focus there. The error is not an alert
    // (AECI-1859): focus moves after the render, once the field's
    // `aria-describedby` names the error, so the focus reads it.
    this.submitAttempted.set(true);
    await submit(this.form, {
      onInvalid: () => this.focusAfterRender(this.emailInput),
      action: async (f) => {
        const email = f().value().email.trim();
        try {
          await this.auth.sendMagicLink(email, this.returnPath());
          writeLastSignInMethod('email');
          this.started.emit('email');
          this.sent.emit(email);
        } catch {
          // Notice, not a form error — a `ValidationError` would mark the form
          // invalid, so the retry the copy invites would stop at `onInvalid`.
          this.submitFailed.set(true);
        }
        return undefined;
      },
    });
  }

  protected async onOAuth(provider: OAuthProvider): Promise<void> {
    if (this.unavailable() || this.oauthPending() !== null) return;
    this.submitFailed.set(false);
    this.oauthPending.set(provider);
    try {
      // Written before the redirect: once it succeeds this page is gone.
      writeLastSignInMethod(OAUTH_METHOD[provider]);
      this.started.emit(OAUTH_METHOD[provider]);
      await this.auth.signInWithProvider(provider, this.returnPath());
      // Success = the browser is navigating away; keep the buttons disabled.
    } catch {
      this.oauthPending.set(null);
      this.submitFailed.set(true);
    }
  }

  /** Focus an element of the branch the next render swaps in. */
  private focusAfterRender(target: () => ElementRef<HTMLElement> | undefined): void {
    afterNextRender(() => target()?.nativeElement.focus(), { injector: this.injector });
  }
}
