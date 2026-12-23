import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { signInQueryParams } from '../../auth/return-path';

/**
 * `aec-stack-session-ended`: the step a My stack surface shows when a write found the
 * session gone (AECI-2551, `docs/MY_STACK_SPEC.md` §6 "When a save fails").
 *
 * `MyStackStore` decides it, by the rule the authenticated reads use
 * (`auth/session-recovery.ts`, AECI-954): a `401` first asks the browser to repair its
 * session, and the write is retried once when one survives. Only when none does is the
 * session over. Then this says so, and "Sign in again" goes to
 * `/auth/login?return=<this page>` (`signInQueryParams`), so the reader comes back to
 * where they were. It is a link, not an automatic redirect, so the reader reads why.
 *
 * It is a plain `/auth/login` link, not the sign-in dialog (AECI-2477). An ended session
 * is the expired-session pattern, and `docs/AUTH_AND_RLS.md` §3.1d keeps every one of
 * those on the page, as `/account` "Sign in again" and the review form's prompt are.
 * The header turns to "Sign in" at the same moment, and that one opens the dialog. Both
 * come back to this page, and the intent saves the product either way.
 *
 * On the product page the hero records the save intent first, as the signed-out
 * button does, so a save the session cut short completes on the way back.
 *
 * `role="alert"`: it appears in answer to the reader's own press, and it replaces the
 * "Try again" a reader could otherwise press forever.
 */
@Component({
  selector: 'aec-stack-session-ended',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  host: { class: 'block' },
  template: `
    <p
      role="alert"
      class="flex flex-wrap items-center gap-x-2 text-sm font-semibold"
      [class]="onBrand() ? 'text-(--text-on-brand)' : 'text-(--text-primary)'"
      data-testid="stack-session-ended"
    >
      <span i18n="@@myStack.session.ended">Your session has ended.</span>{{ ' ' }}
      <a
        routerLink="/auth/login"
        [queryParams]="signInParams()"
        [class]="linkClass()"
        data-testid="stack-session-sign-in"
        i18n="@@myStack.session.signIn"
        >Sign in again</a
      >
    </p>
  `,
})
export class StackSessionEnded {
  private readonly router = inject(Router);

  /** `on-brand` in the product hero, on the Forest ground. */
  readonly tone = input<'default' | 'on-brand'>('default');

  protected readonly onBrand = computed(() => this.tone() === 'on-brand');

  /** Back to this page after sign-in. Read when the step shows. */
  protected readonly signInParams = computed(() => signInQueryParams(this.router.url));

  protected readonly linkClass = computed(
    () =>
      'inline-flex min-h-11 items-center rounded-mark underline underline-offset-3 focus-visible:outline-3 focus-visible:outline-offset-3 ' +
      (this.onBrand()
        ? 'text-(--text-on-brand) focus-visible:outline-(--focus-ring-on-brand)'
        : 'text-(--accent-primary) hover:text-(--accent-primary-hover) focus-visible:outline-(--accent-primary)'),
  );
}
