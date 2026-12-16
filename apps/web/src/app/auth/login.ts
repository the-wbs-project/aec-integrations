import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';

import { AuthService } from './auth.service';
import { safeReturnPath } from './return-path';
import { hasLiveSession } from './session-recovery';
import { SignInForm } from './sign-in-form';
import { AecButton } from '../shared/button/button';
import { AecCard } from '../shared/card/card';

/**
 * Every `?error=` code `/auth/callback` sends back here
 * (`server/routes/auth-callback.ts`, `failSignin`). Each one gets its own notice
 * (AECI-1100). Anything else, including a hand-edited URL, maps to `null` and
 * renders nothing, so a crafted `?error=` can never put text on this page.
 */
const CALLBACK_ERROR_CODES = [
  'link_invalid',
  'provider_failed',
  'missing_code',
  'auth_not_configured',
  'profile_unavailable',
] as const;
export type CallbackErrorCode = (typeof CALLBACK_ERROR_CODES)[number];

export function callbackErrorCode(raw: string | null): CallbackErrorCode | null {
  return (CALLBACK_ERROR_CODES as readonly string[]).includes(raw ?? '')
    ? (raw as CallbackErrorCode)
    : null;
}

/**
 * `/auth/login` (AECI-194 / Phase 5.3) — the first user-facing auth surface:
 * magic-link email (Signal Forms, per ADR 0009) + Microsoft, LinkedIn and Google
 * OAuth (AECI-2251 / AECI-2252), all redirecting through
 * `/auth/callback?return=<path>` (the AECI-195 exchange). The buttons, the email
 * form and the Terms line are `SignInForm` (AECI-2477), which the sign-in dialog
 * renders too. This page keeps the parts only it has: the callback-error notices,
 * the silent resume and the "Check your email" panel. It stays the sign-in for
 * direct visits, emailed links, expired sessions and the auth gates' redirects.
 *
 * The `?return=` query param carries the visitor's pre-login location; it is
 * narrowed by `safeReturnPath` at this route boundary (and again inside
 * `AuthService`) so a hostile link can never bounce the user off-site after
 * sign-in — the "no open redirect" acceptance criterion.
 *
 * SSR renders the full form shell (cache-safe: `/auth/*` is non-cacheable via
 * the fail-closed route classifier in `server-runtime.ts`, no classifier
 * change needed). Browser-only concerns — probing the SSR-injected public
 * Supabase config and the Supabase calls themselves — run in
 * `afterNextRender` / user events, mirroring `SearchPage`. When the env has
 * no Supabase config the page degrades to a "temporarily unavailable" notice
 * with disabled actions, mirroring the Algolia-absent search path.
 *
 * ── THE TERMS LINE (AECI-1637) ──────────────────────────────────────────────
 * Lives in `SignInForm`, so the page and the dialog show it from one template.
 *
 * ── SILENT RESUME (AECI-954) ────────────────────────────────────────────────
 * Arriving here with `?return=` and a session that is still good means the
 * visitor does NOT need to sign in — they need their access token refreshed. That
 * is the ordinary "my login timed out" state: the access token lives about an
 * hour, the refresh token beside it lives weeks, and `@supabase/ssr` trades one
 * for the other inside `getSession()`.
 *
 * The SSR gate on `/vendor` and `/admin` now tries that trade itself before the
 * render (`server/auth/session-refresh.ts`), so this page only sees the cases
 * where it failed, such as GoTrue being unreachable. Those bounce a 401 here.
 * This page finishes the job: with a cookie present it paints a brief
 * "restoring" panel instead of the form, probes once, and navigates straight back
 * to the return path when a session survives. The visitor sees a flash, not a
 * magic-link round trip. A probe that finds nothing falls through to the form,
 * which is the correct answer for a genuinely dead session.
 *
 * Two properties keep this from misbehaving. It only runs with a `?return=`
 * path — a deliberate visit to bare `/auth/login` always shows the form. And it
 * cannot loop: the gates that send visitors here only redirect when their own
 * session probe reports signed OUT, so a session this page successfully restores
 * can never be bounced straight back (see `auth/session-recovery.ts`).
 */
@Component({
  selector: 'aec-login-page',
  imports: [AecButton, AecCard, SignInForm],
  templateUrl: './login.html',
})
export class LoginPage {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);
  private readonly injector = inject(Injector);

  /**
   * Focus targets for the two view swaps (AECI-829, WCAG 4.1.3). Each swap
   * destroys the button that held focus, so focus moves to the new view's
   * heading or field instead of falling back to `<body>`.
   */
  private readonly sentHeading = viewChild<ElementRef<HTMLElement>>('sentHeading');
  private readonly signInForm = viewChild(SignInForm);

  /** Validated same-origin return path threaded into both auth flows. */
  protected readonly returnPath = safeReturnPath(this.route.snapshot.queryParamMap.get('return'));

  /**
   * Why `/auth/callback` bounced the visitor here, or `null` for a plain visit.
   * The template renders one notice per code:
   * - `link_invalid` (AECI-1100): the magic link expired or was already used.
   *   The common case: links expire, mail scanners pre-open them, and people
   *   click twice.
   * - `provider_failed` (AECI-2251): a Microsoft, LinkedIn or Google sign-in
   *   came back failed. The person cancelled, or the account shared no email.
   * - `missing_code` (AECI-1100): the callback arrived without its sign-in code.
   * - `auth_not_configured` (AECI-1100): the server has no Supabase config. Same
   *   copy as the browser-side `unavailable()` notice, shown once.
   * - `profile_unavailable` (AECI-770): sign-in worked but the profile could not
   *   be created, so the callback signed the visitor out.
   */
  protected readonly callbackError = callbackErrorCode(
    this.route.snapshot.queryParamMap.get('error'),
  );

  /** Set to the submitted address on success; flips to "Check your email". */
  protected readonly emailSent = signal<string | null>(null);

  /** The last address a link went to, so "Use a different email" starts from it. */
  protected readonly lastEmail = signal('');

  /** True once the browser knows the public Supabase config is absent. */
  protected readonly unavailable = signal(false);

  /**
   * True while the silent-resume probe is in flight — see the class docblock.
   * Replaces the form with a short "restoring" panel so a visitor who is about to
   * be sent onward never sees a sign-in form flash first. Stays `false` during
   * SSR and for anyone with no session cookie, so the form is the default.
   */
  protected readonly resuming = signal(false);

  /** The restoring panel's sentence. One definition, drawn twice: visible but
   *  hidden from assistive tech in the panel, and spoken by the always-mounted
   *  live region through {@link resumeStatus} (AECI-1858). */
  protected readonly resumingMessage = $localize`:@@auth.login.resuming.body:One moment. We're picking up where you left off.`;

  /** The resume's live region text: empty until the resume starts, so the region
   *  exists before its text arrives and a screen reader announces it. */
  protected readonly resumeStatus = computed(() => (this.resuming() ? this.resumingMessage : ''));

  /** The "temporarily unavailable" notice's box. The always-mounted region wears
   *  it only while the notice shows, and is `sr-only` otherwise. */
  protected readonly unavailableClass =
    'mt-6 rounded-control border bg-(--surface-sunken) px-4 py-3 text-t-14 font-semibold text-(--text-primary)';

  constructor() {
    this.titleSvc.setTitle($localize`:@@auth.login.metaTitle:Sign in · AEC Integrations`);
    // Utility page — stays out of the index, like the request forms.
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });

    // Browser-only: probe the SSR-injected public config. During SSR the
    // signal stays false, so the cacheless SSR shell always paints the form.
    afterNextRender(() => {
      this.unavailable.set(!this.auth.isConfigured());
      void this.resumeSession();
    });
  }

  /**
   * The silent resume. Synchronous cookie check first so the panel swaps in the
   * same tick as hydration — the async probe loads the ~58 kB `@supabase/ssr`
   * chunk, and painting the form for that long only to replace it is the flicker
   * this avoids.
   */
  private async resumeSession(): Promise<void> {
    if (this.unavailable()) return;
    if (this.returnPath === '/') return;
    if (!this.auth.hasSessionCookie()) return;

    this.resuming.set(true);
    if (await hasLiveSession(this.auth)) {
      // `navigateByUrl` resolves `false` when the router refuses or redirects the
      // navigation. On success this component is being torn down, so leaving the
      // panel up is what keeps the form from flashing behind the outgoing view;
      // on refusal the form is the only thing left to offer.
      if (await this.router.navigateByUrl(this.returnPath)) return;
    }
    this.resuming.set(false);
  }

  /** A link was sent: swap in "Check your email" and move focus to its heading. */
  protected onSent(email: string): void {
    this.lastEmail.set(email);
    this.emailSent.set(email);
    this.focusAfterRender(this.sentHeading);
  }

  /** Resets from the "Check your email" panel back to the form. */
  protected useDifferentEmail(): void {
    this.emailSent.set(null);
    afterNextRender(() => this.signInForm()?.focusEmail(), { injector: this.injector });
  }

  /** Focus an element of the branch the next render swaps in. */
  private focusAfterRender(target: () => ElementRef<HTMLElement> | undefined): void {
    afterNextRender(() => target()?.nativeElement.focus(), { injector: this.injector });
  }
}
