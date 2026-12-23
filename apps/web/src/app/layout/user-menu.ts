/**
 * Signed-in user menu — the desktop header's top-right account control (AECI-259).
 *
 * A dropdown with what belongs to the *person* rather than to the public site:
 * who they are, Account, the portal doors their role opens, and Sign out.
 *
 * ── The identity block (AECI-850) ───────────────────────────────────────────
 * The panel opens with `<aec-account-identity>` — avatar, name, email, role —
 * above a hairline, then the destinations. Anchor reference: **Laravel Cloud**
 * (`https://mobbin.com/screens/a7e6e8fb-309d-4fdd-b3c3-8658be5a7f52`), with the
 * role pill from Hootsuite; both are departures from the Stripe site-chrome
 * anchor and are recorded as such in `DESIGN.md`.
 *
 * The block exists because this menu is the only place the site says *which*
 * account is signed in. Two accounts (a personal magic-link one and a Google
 * one) look identical from a generic glyph, and on a site where role decides
 * which portal doors exist, "signed in as who, with what standing" is the first
 * question the menu should answer.
 *
 * ── Why the portal doors live here ───────────────────────────────────────────
 * The primary row is the *public directory's* navigation: it renders on cached,
 * indexable pages and its width is budgeted and closed (`DESIGN.md` §Navigation).
 * `/admin` and `/vendor` are private, `noindex`, role-gated surfaces, so a door
 * to either in that row would make the row's width depend on who is looking.
 * This menu is already the viewer-dependent region of the header — it only mounts
 * when signed in — which makes the header parse cleanly: **the row is the site;
 * the avatar is you and what you can operate.**
 *
 * Each door is ONE link. Both portals own their own navigation once you are
 * inside them (`admin/admin-shell.ts` renders `ADMIN_NAV_GROUPS`;
 * `vendor/vendor-portal-nav.ts` renders `VENDOR_NAV_ITEMS`), so the header does
 * not restate either IA. An earlier iteration duplicated the whole eleven-screen
 * `/admin` list into the header's "More" overflow menu; that menu is gone and its
 * public destinations now live in the footer.
 *
 * The operator-backlog badge sits on this menu's trigger, following the Admin
 * door. Since AECI-922 it is the SUM of the three Operations queues (reviews,
 * correction requests, vendor claims), which is the number `/admin` shows on its
 * own Operations trigger.
 *
 * The component is only mounted when `SessionStatus.signedIn()` is true (the
 * parent header guards it), mirroring the former account link. Nothing here is
 * visitor-state-dependent beyond that mount, so the cached SSR HTML renders the
 * neutral "Sign in" CTA instead (§8).
 *
 * The dropdown uses `BrnPopover` (extends `BrnDialog`): CDK overlay, focus trap, Escape / outside-click close, focus
 * return to the trigger, and automatic `aria-haspopup`/`aria-expanded`/
 * `aria-controls` on the trigger. The content (a link + a sign-out button) lives
 * in an `ng-template` that only mounts on click, so SSR renders just the static
 * trigger. We keep it a plain list of focusable controls inside the focus trap
 * (no `role="menu"`/roving tabindex) — same approach as the nav overlay.
 */
import { NgOptimizedImage } from '@angular/common';
import { Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BrnPopover, BrnPopoverContent, BrnPopoverTrigger } from '@spartan-ng/brain/popover';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { AdminStatus } from '../admin/admin-status';
import { AdminSummaryStore } from '../admin/admin-summary.store';
import { Analytics } from '../analytics/analytics';
import { AuthService } from '../auth/auth.service';
import { SessionStatus } from '../auth/session-status';
import { signOutAndGoHome } from '../auth/sign-out';
import { VendorStatus } from '../vendor/vendor-status';

import { AccountIdentity } from './account-identity';
import { ON_FOREST_FOCUS_RING } from './header-link-classes';
import { AecIcon } from '../shared/icon/icon';

@Component({
  selector: 'aec-user-menu',
  imports: [
    AecIcon,
    NgOptimizedImage,
    RouterLink,
    BrnPopover,
    BrnPopoverContent,
    BrnPopoverTrigger,
    AccountIdentity,
  ],
  template: `
    <button
      brnPopoverTrigger
      [brnPopoverTriggerFor]="menu"
      type="button"
      [class]="triggerClass"
      aria-label="Account menu"
      i18n-aria-label="@@app.header.account.menu.aria"
      [attr.aria-describedby]="showBadge() ? 'aec-user-menu-pending' : null"
      (click)="adminStatus.ensureProbed()"
    >
      <!-- The photo REPLACES the glyph rather than layering over it, and the
           glyph is the base state on purpose: the photo only lands with the
           async session snapshot, and magic-link accounts never have one, so the
           glyph is the permanent trigger for most signed-in visitors. Swapping a
           letter in here instead would flicker on every page load, because the
           email is not cached the way the role is.

           A dead photo URL falls back to that same glyph: user_metadata only
           refreshes at re-authentication, so a session outlives the Google CDN
           URL it carries, and an empty alt makes a browser collapse a broken
           image to NOTHING rather than to a broken-image icon, leaving an empty
           circle where the account control should be. No pre-hydration net is needed
           here (unlike LogoOrInitial): the photo lands with the async snapshot,
           so this image is only ever created client-side, well after the (error)
           listener can be attached. -->
      @if (photo(); as src) {
        <img
          [ngSrc]="src"
          alt=""
          aria-hidden="true"
          width="36"
          height="36"
          referrerpolicy="no-referrer"
          class="h-full w-full rounded-full object-cover"
          (error)="photoFailed.set(true)"
        />
      } @else {
        <aec-icon name="user" decorative [size]="5" />
      }
      @if (showBadge()) {
        <span
          class="absolute -end-2 -top-2 inline-flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full px-1 text-t-12 font-bold leading-none text-(--surface-base) ring-2 ring-(--text-on-brand) bg-(--color-status-error)"
          aria-hidden="true"
          >{{ badgeText() }}</span
        >
        <span id="aec-user-menu-pending" class="sr-only" i18n="@@admin.nav.pendingTotal"
          >{{ pending() }} items awaiting action</span
        >
      }
    </button>

    <brn-popover #menu="brnPopover" class="contents" align="end" [sideOffset]="8">
      <ng-template brnPopoverContent>
        <div
          class="aec-popover w-64 p-2"
          i18n-aria-label="@@app.header.account.menu.aria"
          aria-label="Account menu"
        >
          <!-- Identity first, then the things you can do (AECI-850). The panel grew
               to 16rem here because an email is the widest string the panel
               carries and truncating it to ~14 characters told the reader
               nothing. -->
          <aec-account-identity />

          <!-- Destinations. The portal doors joined the Account group rather
               than keeping a rule of their own: with the identity block above,
               a per-door divider made a 14-rem panel read as four stacked
               fragments. Still one link each: the portal owns its own nav once
               you are inside it, so the header never restates either IA. Only
               one door can ever show in practice (requireVendor rejects site
               admins), but both are rendered independently rather than as an
               either/or, so neither depends on the other's gate being correct. -->
          <div class="mt-1 border-t border-(--border-default) pt-1">
            <a
              routerLink="/account"
              (click)="menu.close()"
              class="block rounded-mark px-3 py-2 text-sm font-normal text-(--text-primary) hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
              i18n="@@app.header.account"
            >
              Account
            </a>
            <!-- AECI-2501: My stack, only while the tier's switch is on (MY_STACK_ON).
                 This menu is a lazy chunk, so the flag stays out of the initial bundle. -->
            @if (myStackOn) {
              <a
                routerLink="/account/stack"
                (click)="menu.close()"
                class="block rounded-mark px-3 py-2 text-sm font-normal text-(--text-primary) hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                data-testid="user-menu-my-stack"
                i18n="@@app.header.myStack"
              >
                My stack
              </a>
            }
            @if (adminStatus.isAdmin()) {
              <a
                routerLink="/admin"
                (click)="menu.close()"
                class="block rounded-mark px-3 py-2 text-sm font-normal text-(--text-primary) hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                i18n="@@app.header.adminPortal"
              >
                Admin portal
              </a>
            }
            @if (vendorStatus.isVendor()) {
              <a
                routerLink="/vendor"
                (click)="menu.close()"
                class="block rounded-mark px-3 py-2 text-sm font-normal text-(--text-primary) hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                i18n="@@app.header.vendorPortal"
              >
                Vendor portal
              </a>
            }
          </div>

          <div class="mt-1 border-t border-(--border-default) pt-1">
            <button
              type="button"
              (click)="onSignOut()"
              class="block w-full cursor-pointer rounded-mark px-3 py-2 text-start text-sm font-normal text-(--text-primary) hover:bg-(--surface-sunken) hover:text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
              i18n="@@app.header.signOut"
            >
              Sign out
            </button>
            @if (signOutFailed()) {
              <p
                class="px-3 py-1 text-xs text-(--color-status-error)"
                i18n="@@app.header.signOut.failed"
              >
                Couldn’t sign out. Try again.
              </p>
            }
          </div>
        </div>
      </ng-template>
    </brn-popover>
  `,
})
export class UserMenu {
  /** The tier's My stack switch (AECI-2474), read from the page, never the API. */
  protected readonly myStackOn = inject(MY_STACK_ON);
  protected readonly adminStatus = inject(AdminStatus);
  protected readonly vendorStatus = inject(VendorStatus);
  private readonly session = inject(SessionStatus);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly auth = inject(AuthService);
  private readonly analytics = inject(Analytics);

  /** The identity-provider photo for the trigger, or null — null is the normal
   *  magic-link case and keeps the neutral glyph (AECI-850). */
  private readonly avatarUrl = this.session.avatarUrl;

  /** Flipped by the `<img>`'s `(error)` handler. `linkedSignal` re-seeds it from
   *  `avatarUrl`, so a later snapshot carrying a fresh URL gets a fresh attempt
   *  instead of inheriting the dead one's failure. */
  protected readonly photoFailed = linkedSignal<string | null, boolean>({
    source: this.avatarUrl,
    computation: () => false,
  });

  /** The URL actually rendered: null once the photo has failed, which drops the
   *  trigger back to the neutral person glyph rather than an empty circle. */
  protected readonly photo = computed(() => (this.photoFailed() ? null : this.avatarUrl()));

  protected readonly signOutFailed = signal(false);

  /** Live operator backlog — every Operations queue except Re-index, the same
   *  sum the console's own Operations trigger shows (AECI-922). It counted
   *  pending reviews alone until then, which made the header quieter than the
   *  console about the identical backlog. 0 until the shared role probe seeds the
   *  store. */
  protected readonly pending = computed(() => this.summaryStore.operationsTotal());

  /**
   * The trigger on the Forest header (AECI-1771). It stays a circle, because a
   * person is a circle. A Bone-wash fill with a 1px edge from the unlayered
   * `.aec-on-brand-edge` class, which computes to `--border-on-brand-strong`
   * (4.01:1; the wash alone is 1.33:1, no boundary). The class predates
   * AECI-2088, when a `border-(--x)` utility lost to the global `*` rule. Bone glyph (8.31:1 on the wash), a deeper wash on hover, and the Bone
   * focus ring. 44px, the main-control size.
   */
  protected readonly triggerClass =
    'relative inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border aec-on-brand-edge bg-(--surface-on-brand-wash) text-(--text-on-brand) transition-colors hover:bg-(--surface-on-brand-wash-hover) ' +
    ON_FOREST_FOCUS_RING;

  /** The badge shows only for an admin with something waiting. */
  protected readonly showBadge = computed(() => this.adminStatus.isAdmin() && this.pending() > 0);

  /** Capped so the badge can't grow unbounded. */
  protected readonly badgeText = computed(() =>
    this.pending() > 9 ? '9+' : String(this.pending()),
  );

  protected async onSignOut(): Promise<void> {
    this.signOutFailed.set(false);
    // On success the browser navigates to "/" (hard redirect); on failure keep
    // the menu open and surface a retryable notice.
    const ok = await signOutAndGoHome(this.auth, this.analytics);
    if (!ok) this.signOutFailed.set(true);
  }
}
