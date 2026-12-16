import { Injectable, computed, signal } from '@angular/core';

/**
 * Which prompt opened the dialog. It picks the dialog's title:
 * - `header`: the header and mobile-menu "Sign in", "Sign in to AEC Integrations";
 * - `review`: "Sign in to review", "Sign in to leave a review";
 * - `stack`: "Add to my stack", "Sign in to save your stack" (mock-up 1b).
 */
export type SignInDialogPrompt = 'header' | 'review' | 'stack';

/** How the dialog was opened. */
export interface SignInDialogOpening {
  readonly prompt: SignInDialogPrompt;
  /** Where the reader lands after signing in: the trigger link's own `?return=`. */
  readonly returnPath: string;
  /** The product the reader comes back to, for "You'll come back to <product>." */
  readonly product?: string | null;
  /**
   * Where focus goes when the dialog closes. Absent: the element that had focus
   * when it opened (the trigger), as the CDK does. The mobile menu passes its
   * toggle, because the menu closes and hides the trigger.
   */
  readonly returnFocus?: HTMLElement | null;
  /** Runs when the dialog closes before any sign-in method started. */
  readonly onDismiss?: () => void;
}

/**
 * Root state for the one sign-in dialog (AECI-2477), the same shape as
 * `ClaimDialogService`: a root service that holds the open state and the opener the
 * dialog registers. Every in-page sign-in prompt opens it through here, and
 * `SignInDialogHost` (in the app shell) mounts the dialog.
 *
 * **Why an opener callback, not an effect.** `BrnDialog.open()` throws NG0602 inside
 * an `effect()`. The dialog registers a plain callback, and `open()` calls it from the
 * click handler. The first click arrives before the `@defer`-loaded dialog exists, so
 * the dialog opens itself after its first render, because `isOpen()` is already true.
 *
 * SSR-neutral: a fresh service is closed and has no host, so cached HTML is the same
 * for every visitor.
 */
@Injectable({ providedIn: 'root' })
export class SignInDialogService {
  private readonly active = signal<SignInDialogOpening | null>(null);
  private readonly hosts = signal(0);
  private opener: (() => void) | null = null;
  private methodStarted = false;

  /** How the open dialog was opened, or `null` when it is closed. */
  readonly opening = this.active.asReadonly();
  readonly isOpen = computed(() => this.active() !== null);
  /** Whether a `SignInDialogHost` is mounted. With none, a trigger follows its link. */
  readonly hosted = computed(() => this.hosts() > 0);

  open(opening: SignInDialogOpening): void {
    this.methodStarted = false;
    this.active.set(opening);
    this.opener?.();
  }

  /** The form started a sign-in method, so a later close is not a dismissal. */
  markStarted(): void {
    this.methodStarted = true;
  }

  /** Every close: Escape, the backdrop, Cancel, the close button. */
  close(): void {
    const opening = this.active();
    this.active.set(null);
    if (opening && !this.methodStarted) opening.onDismiss?.();
    this.methodStarted = false;
  }

  /** A host mounts. Returns its unmount. */
  attachHost(): () => void {
    this.hosts.update((n) => n + 1);
    return () => {
      this.hosts.update((n) => n - 1);
      this.active.set(null);
    };
  }

  /** The dialog hands over its imperative `open()`. Returns its removal. */
  registerOpener(opener: () => void): () => void {
    this.opener = opener;
    return () => {
      if (this.opener === opener) this.opener = null;
    };
  }
}
