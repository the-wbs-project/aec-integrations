import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';
import { NavigationStart, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter } from 'rxjs';

import { SignInDialogService } from './sign-in-dialog.service';
import { AuthService } from '../auth.service';
import { SignInForm } from '../sign-in-form';
import { AecButton } from '../../shared/button/button';

/**
 * The sign-in dialog (AECI-2477, mock-up 1b): the four ways in and the Terms line
 * over the page the reader is on. A `BrnDialog` around `SignInForm`, the same form
 * `/auth/login` renders, so the Terms line is the page's word for word. Mounted
 * once by `SignInDialogHost` inside a `@defer`.
 *
 * Every method leaves the page and comes back to the trigger's `?return=`: the three
 * providers redirect, and the emailed link opens `/auth/callback` in a new tab. The
 * callback runs the same profile ensure, Terms acceptance, Terms box and `/welcome`
 * steps as a sign-in from the page.
 *
 * **Never opened from an `effect()`** (NG0602). The dialog registers its `open()` with
 * `SignInDialogService`, which calls it from the click handler. The first click arrives
 * before this component exists, so it opens itself once, after its first render.
 *
 * **Focus.** It opens on its title (`autoFocus: 'first-heading'`), the CDK traps focus
 * inside, and on close focus returns to the trigger, or to the opening's
 * `returnFocus` (the mobile menu's toggle, see `onClosed`). A navigation, such as
 * the Terms line's links, closes it, so it never stays over the next page. After a sent link the title is replaced,
 * so focus moves to the new "Check your email" heading (WCAG 4.1.3, as on the page).
 *
 * **Layout.** Mock-up 1b: `min(92vw, 28rem)` wide, 24px padding and 32px from `sm`,
 * a centred title and description, Cancel under the email button, then the Terms
 * line. It scrolls inside at `90dvh` on a short screen.
 */
@Component({
  selector: 'aec-sign-in-dialog',
  host: { class: 'contents' },
  imports: [
    AecButton,
    BrnDialog,
    BrnDialogContent,
    BrnDialogClose,
    BrnDialogTitle,
    BrnDialogDescription,
    SignInForm,
  ],
  template: `
    <brn-dialog [autoFocus]="'first-heading'" (closed)="onClosed()">
      <ng-template brnDialogContent>
        <!-- Opened from "Add to my stack", the panel names the product the reader is
             saving, so it is private to analytics (ph-no-capture), as every My stack
             control is (AECI-2550): no dead click, autocapture or web-vitals target. -->
        <div
          class="aec-dialog max-h-[90dvh] w-[min(92vw,28rem)] overflow-y-auto p-6 sm:p-8"
          [class.ph-no-capture]="dialog.opening()?.prompt === 'stack'"
          data-testid="sign-in-dialog"
        >
          @if (dialog.opening(); as opening) {
            @if (sentTo(); as sentTo) {
              <!-- ── Check your email: the page's copy, the same i18n ids ── -->
              <p class="aec-overline text-(--text-secondary)" i18n="@@auth.login.sent.eyebrow">
                Magic link sent
              </p>
              <h2
                #sentHeading
                brnDialogTitle
                tabindex="-1"
                class="mt-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                i18n="@@auth.login.sent.title"
              >
                Check your email
              </h2>
              <p
                brnDialogDescription
                class="mt-4 text-t-16 leading-relaxed text-(--text-secondary)"
                i18n="@@auth.login.sent.body"
              >
                We sent a sign-in link to <strong class="text-(--text-primary)">{{ sentTo }}</strong
                >. Open it on this device to finish signing in. The link expires shortly, so use it
                soon.
              </p>
              <div class="mt-8 flex flex-wrap gap-3">
                <button
                  aecButton
                  variant="secondary"
                  type="button"
                  (click)="useDifferentEmail()"
                  i18n="@@auth.login.sent.differentEmail"
                >
                  Use a different email
                </button>
                <button
                  aecButton
                  variant="ghost"
                  type="button"
                  brnDialogClose
                  i18n="@@auth.dialog.close"
                >
                  Close
                </button>
              </div>
            } @else {
              <div class="text-center">
                <h2
                  brnDialogTitle
                  tabindex="-1"
                  class="focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)"
                  data-testid="sign-in-dialog-title"
                >
                  @switch (opening.prompt) {
                    @case ('stack') {
                      <ng-container i18n="@@auth.dialog.title.stack"
                        >Sign in to save your stack</ng-container
                      >
                    }
                    @case ('review') {
                      <ng-container i18n="@@auth.dialog.title.review"
                        >Sign in to leave a review</ng-container
                      >
                    }
                    @default {
                      <ng-container i18n="@@auth.dialog.title.header"
                        >Sign in to AEC Integrations</ng-container
                      >
                    }
                  }
                </h2>
                <p
                  brnDialogDescription
                  class="mt-3 text-t-14 leading-relaxed text-(--text-secondary)"
                >
                  <ng-container i18n="@@auth.login.subtitleShort"
                    >No password needed. Sign in with Microsoft, LinkedIn or Google, or we'll email
                    you a link.</ng-container
                  >
                  @if (opening.product; as product) {
                    {{ ' '
                    }}<ng-container i18n="@@auth.dialog.comeBack"
                      >You'll come back to {{ product }}.</ng-container
                    >
                  }
                </p>
              </div>

              @if (unavailable()) {
                <p
                  class="mt-6 rounded-control border bg-(--surface-sunken) px-4 py-3 text-t-14 font-semibold text-(--text-primary)"
                  role="status"
                  i18n="@@auth.login.unavailable"
                >
                  Sign-in is temporarily unavailable. Please try again later.
                </p>
              }

              <aec-sign-in-form
                idPrefix="sign-in-dialog"
                [returnPath]="opening.returnPath"
                [unavailable]="unavailable()"
                [initialEmail]="lastEmail()"
                (started)="dialog.markStarted()"
                (sent)="onSent($event)"
              >
                <button
                  aecButton
                  variant="ghost"
                  type="button"
                  brnDialogClose
                  [class]="'mt-2 w-full'"
                  i18n="@@auth.dialog.cancel"
                >
                  Cancel
                </button>
              </aec-sign-in-form>
            }
          }
        </div>
      </ng-template>
    </brn-dialog>
  `,
})
export class SignInDialog {
  protected readonly dialog = inject(SignInDialogService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly brn = viewChild(BrnDialog);
  private readonly sentHeading = viewChild<ElementRef<HTMLElement>>('sentHeading');
  private readonly signInForm = viewChild(SignInForm);

  /** The dialog only ever renders in the browser, so the config is known at once. */
  protected readonly unavailable = signal(!this.auth.isConfigured());
  /** The address a link went to: flips the dialog to "Check your email". */
  protected readonly sentTo = signal<string | null>(null);
  /** The last address a link went to, so "Use a different email" starts from it. */
  protected readonly lastEmail = signal('');

  constructor() {
    const unregister = this.dialog.registerOpener(() => {
      this.sentTo.set(null);
      this.brn()?.open();
    });
    this.destroyRef.onDestroy(unregister);
    // A link inside the dialog (the Terms of Service, the Privacy Policy) routes in the
    // app. The overlay would stay over the new page, so a navigation closes it.
    this.router.events
      .pipe(
        filter((e) => e instanceof NavigationStart),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.brn()?.close());
    afterNextRender(() => {
      if (this.dialog.isOpen()) this.brn()?.open();
    });
  }

  protected onSent(email: string): void {
    this.lastEmail.set(email);
    this.sentTo.set(email);
    afterNextRender(() => this.sentHeading()?.nativeElement.focus(), { injector: this.injector });
  }

  protected useDifferentEmail(): void {
    this.sentTo.set(null);
    afterNextRender(() => this.signInForm()?.focusEmail(), { injector: this.injector });
  }

  protected onClosed(): void {
    // Read before `close()` clears the opening. The CDK restores focus to the trigger
    // as the overlay goes. When the trigger is hidden by then (the mobile menu closed
    // under the dialog), focus moves to the opening's `returnFocus` once it has.
    // A `[restoreFocus]` binding cannot do this: the opener runs before change
    // detection, so the binding would still hold the previous opening's value.
    const returnFocus = this.dialog.opening()?.returnFocus ?? null;
    this.sentTo.set(null);
    this.dialog.close();
    if (returnFocus) setTimeout(() => returnFocus.focus());
  }
}
