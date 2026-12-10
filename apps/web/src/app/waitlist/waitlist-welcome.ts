import { Component, afterNextRender, inject, signal } from '@angular/core';

import { WaitlistWelcomeService } from './waitlist-welcome.service';
import { AecIcon } from '../shared/icon/icon';
import { AecButton } from '../shared/button/button';

/**
 * Waitlist welcome banner (AECI-243 / Phase 7.9, §11.2).
 *
 * A small, dismissible "Thanks for waiting" strip shown to subscribers arriving
 * from the launch email's `?ref=waitlist&token=xyz` link. It is **edge-cache
 * neutral** (§9.1a): `show` defaults `false` so SSR renders nothing, and the
 * banner only reveals itself post-hydration inside `afterNextRender` — mirroring
 * `ConsentBanner`. The same browser-only pass logs the campaign token to
 * `page_views` once (via `WaitlistWelcomeService`), and dismissal persists in
 * `localStorage`, so no visitor state ever reaches the URL-keyed cache.
 *
 * Display and attribution are independent: the banner shows for any
 * `?ref=waitlist` arrival, while the token POST fires only when a token is
 * present (and hasn't been logged before).
 *
 * Rendered once in the app shell (`app.ts`). Non-modal; keyboard-reachable; all
 * copy is i18n-wrapped; light-theme tokens only.
 */
@Component({
  selector: 'aec-waitlist-welcome',
  imports: [AecButton, AecIcon],
  template: `
    @if (show()) {
      <aside
        class="aec-notice-neutral border-b bg-(--accent-primary-soft)"
        role="region"
        aria-label="Waitlist welcome"
        i18n-aria-label="@@waitlist.welcome.regionLabel"
      >
        <div
          class="mx-auto flex w-full max-w-[1328px] items-center justify-between gap-4 px-6 py-3 md:px-8 lg:px-12"
        >
          <p class="text-t-14 leading-6 text-(--text-primary)" i18n="@@waitlist.welcome.message">
            Thanks for waiting. Here's the directory.
          </p>
          <button
            aecButton
            variant="ghost"
            iconOnly
            id="waitlist-dismiss"
            type="button"
            (click)="dismiss()"
            [class]="'-my-1.5'"
            i18n-aria-label="@@waitlist.welcome.dismiss"
            aria-label="Dismiss"
          >
            <aec-icon name="x" decorative [size]="5" />
          </button>
        </div>
      </aside>
    }
  `,
})
export class WaitlistWelcome {
  private readonly welcome = inject(WaitlistWelcomeService);

  /** SSR-neutral: hidden until reconciled in the browser. */
  protected readonly show = signal(false);

  constructor() {
    // Browser-only (afterNextRender never runs during SSR), so neither the
    // reveal decision nor the attribution POST can pollute the cached HTML. The
    // service reads `location.search` (the shell can't get query params from an
    // injected ActivatedRoute/Router); we just reflect its decision here.
    afterNextRender(() => {
      const { showBanner, token } = this.welcome.welcomeState();
      this.show.set(showBanner);
      this.welcome.logAttribution(token);
    });
  }

  protected dismiss(): void {
    this.welcome.dismiss();
    this.show.set(false);
  }
}
