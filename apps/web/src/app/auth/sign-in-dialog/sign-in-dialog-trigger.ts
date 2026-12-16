import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { Directive, ElementRef, PLATFORM_ID, inject, input, output } from '@angular/core';

import { type SignInDialogPrompt, SignInDialogService } from './sign-in-dialog.service';
import { isReplayedEvent } from '../../core/event-replay';
import { safeReturnPath } from '../return-path';

/**
 * Opens the sign-in dialog from a "Sign in" link (AECI-2477). A directive on the
 * anchor itself, after `ClaimDialogTrigger`: a primary click asks
 * `SignInDialogService` to open the one dialog.
 *
 * Progressive enhancement: the anchor keeps a plain `href` to
 * `/auth/login?return=<path>`. Without JS, before hydration, with no
 * `SignInDialogHost`, on a modified or non-primary click, or on an `/auth/*` page,
 * the link is followed. A pre-hydration click that Angular replays after hydration
 * is ignored, because the browser already followed the link (`core/event-replay.ts`).
 * A plain `href`, not `routerLink`, because `RouterLink` navigates whether or not the
 * click was prevented.
 *
 * The dialog's return path is the anchor's own `?return=`, so the dialog and the
 * fallback page always bring the reader back to the same place.
 *
 * The anchor carries `data-sign-in-dialog-trigger`, so a container that routes plain
 * links itself (the mobile menu) can tell this click was taken.
 */
@Directive({
  selector: 'a[aecSignInDialogTrigger]',
  host: {
    'data-sign-in-dialog-trigger': '',
    '(click)': 'onClick($event)',
  },
})
export class SignInDialogTrigger {
  private readonly dialog = inject(SignInDialogService);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly document = inject(DOCUMENT);
  private readonly anchor = inject<ElementRef<HTMLAnchorElement>>(ElementRef);

  /** Which prompt this is. It picks the dialog's title. */
  readonly prompt = input.required<SignInDialogPrompt>({ alias: 'aecSignInDialogTrigger' });
  /** The product the reader comes back to, named in the dialog's description. */
  readonly signInProduct = input<string | null>(null);
  /** Where focus goes when the dialog closes, when the trigger itself will be hidden. */
  readonly signInReturnFocus = input<HTMLElement | null>(null);

  /** The dialog opened from this link. */
  readonly signInOpened = output<void>();
  /** The dialog closed with no sign-in method started. */
  readonly signInDismissed = output<void>();

  protected onClick(event: MouseEvent): void {
    if (isReplayedEvent(event)) return; // the native default already ran
    if (!this.isBrowser || !this.dialog.hosted()) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    // On a sign-in page the page itself is the form: follow the link.
    if (/^\/auth(?:[/?#]|$)/.test(this.document.location?.pathname ?? '')) return;
    event.preventDefault();
    this.signInOpened.emit();
    this.dialog.open({
      prompt: this.prompt(),
      returnPath: returnPathOf(this.anchor.nativeElement),
      product: this.signInProduct(),
      returnFocus: this.signInReturnFocus(),
      onDismiss: () => this.signInDismissed.emit(),
    });
  }
}

/** The `?return=` an anchor's `href` carries, narrowed to a same-origin path. */
export function returnPathOf(anchor: HTMLAnchorElement): string {
  const href = anchor.getAttribute('href') ?? '';
  const query = href.split('#', 1)[0].split('?')[1] ?? '';
  return safeReturnPath(new URLSearchParams(query).get('return'));
}
