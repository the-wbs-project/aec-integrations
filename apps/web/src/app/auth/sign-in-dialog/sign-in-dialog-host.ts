import { Component, DestroyRef, inject } from '@angular/core';

import { SignInDialog } from './sign-in-dialog';
import { SignInDialogService } from './sign-in-dialog.service';

/**
 * The one sign-in dialog (AECI-2477), mounted once in the app shell. Every
 * `aecSignInDialogTrigger` link opens it. Without it the triggers follow their link
 * to `/auth/login`.
 *
 * The dialog, the form and the Supabase calls behind it are `@defer`-loaded on the
 * first open, so they add nothing to the initial JS and render nothing into the
 * cached SSR HTML.
 */
@Component({
  selector: 'aec-sign-in-dialog-host',
  host: { class: 'contents' },
  imports: [SignInDialog],
  template: `
    @defer (when dialog.isOpen()) {
      <aec-sign-in-dialog />
    }
  `,
})
export class SignInDialogHost {
  protected readonly dialog = inject(SignInDialogService);
  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    this.destroyRef.onDestroy(this.dialog.attachHost());
  }
}
