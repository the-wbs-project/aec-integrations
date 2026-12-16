/**
 * Claim offer page (`/claims/offer`, AECI-2428, ADR 0062). The link in an invitation
 * email. An admin made the offer for one email address at one company.
 *
 * Rules, the confirm page's (`claim-confirm.ts`) plus the offer's:
 *
 * - **Opening the link uses nothing.** The SSR HTML is neutral. The browser asks the
 *   API what to show (`peek`) after render, so a mail scanner that fetches the link
 *   without running scripts records nothing, and a scanner that does run them records
 *   only the open. The button (`start`) is the first step that counts as interest.
 * - **Sign-in is required.** The link alone signs nobody in. The button sends the
 *   visitor to the sign-in page and back here. Only a session whose address is the
 *   offered one gets the offer's form.
 * - **A dead link falls back.** An expired, cancelled or used offer sends the visitor
 *   to the company's normal claim page, which says the invitation has expired.
 * - **Not cacheable, not indexed.** `/claims/offer` is on the never-cacheable list
 *   (`isNeverCacheablePath`) and the meta sets `noindex`. The token leaves the address
 *   bar after first render, and the PostHog sanitizer strips `token`, including one
 *   nested in a `return` path (`posthog-url-sanitizer.ts`).
 *
 * The offered address is never shown: the API answers only whether the session is it.
 * Light theme only. Every string is `i18n` or `$localize`.
 */
import {
  Component,
  DOCUMENT,
  ElementRef,
  afterNextRender,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { AuthService } from '../auth/auth.service';
import { canonicalUrl } from '../core/canonical';
import { MetaService } from '../core/meta.service';
import { RequestFormBody } from '../requests/request-form-body';
import { RequestsApi } from '../requests/requests-api';
import { AecButton } from '../shared/button/button';
import { AecCard } from '../shared/card/card';

/**
 * `no-token`: reached without `?token=`. `loading`: asking the API. `invite`: live,
 * not signed in, the button. `starting`: the button's call is in flight. `form`: live,
 * signed in as the offered address. `other`: live, signed in as another address.
 * `not-found`: the token matched nothing. `error`: retryable.
 */
type ClaimOfferStatus =
  | 'no-token'
  | 'loading'
  | 'invite'
  | 'starting'
  | 'form'
  | 'other'
  | 'not-found'
  | 'error';

/** Size, weight and face come from the unlayered global h1 rule (the Headline role). */
const HEADLINE = 'text-(--text-primary) outline-none';
const BODY = 'mt-4 text-t-16 leading-relaxed text-(--text-secondary)';

@Component({
  selector: 'app-claim-offer',
  imports: [AecButton, AecCard, RequestFormBody, RouterLink],
  template: `
    @if (status() === 'form' && vendor(); as v) {
      <!-- The claim form itself, as the routed claim page renders it. -->
      <div class="mx-auto w-full max-w-2xl px-6 py-8 text-(--text-primary) md:py-12">
        <p
          class="mb-6 rounded-panel bg-(--accent-primary-soft) px-4 py-3 text-t-14 text-(--text-primary)"
          i18n="@@claimOffer.form.notice"
        >
          You are signed in with the address your invitation was sent to, so you can skip the email
          confirmation. Add your name and title, tick the box, and send.
        </p>
        <aec-request-form-body
          entity="vendor"
          kind="claim"
          [slug]="v.slug"
          [company]="v.name"
          [offerToken]="token"
          [lockedEmail]="email()"
          variant="page"
          (approved)="openPortal(v.slug)"
        />
      </div>
    } @else {
      <!-- A focused flow (DESIGN.md "The Page-Width Rule"), like the confirm page. -->
      <div class="mx-auto w-full max-w-2xl px-6 py-16 text-(--text-primary) md:py-24">
        <div aecCard [class]="'p-6 sm:p-8 md:p-10'">
          @switch (status()) {
            @case ('no-token') {
              <h1 [class]="headline" i18n="@@claimOffer.noToken.headline">Claim your company</h1>
              <p [class]="body" i18n="@@claimOffer.noToken.body">
                To use an invitation, open the whole link from the email we sent you.
              </p>
              <a
                aecButton
                routerLink="/vendor-program"
                [class]="'mt-6'"
                i18n="@@claimOffer.restart"
              >
                Go to the vendor program
              </a>
            }
            @case ('not-found') {
              <h1 #heading tabindex="-1" [class]="headline" i18n="@@claimOffer.notFound.headline">
                This invitation link is not valid
              </h1>
              <p [class]="body" i18n="@@claimOffer.notFound.body">
                Check that you opened the whole link from the email. You can still claim your
                company from the vendor program.
              </p>
              <a
                aecButton
                routerLink="/vendor-program"
                [class]="'mt-6'"
                i18n="@@claimOffer.restart"
              >
                Go to the vendor program
              </a>
            }
            @case ('other') {
              <h1 #heading tabindex="-1" [class]="headline" i18n="@@claimOffer.other.headline">
                This invitation is for a different email address
              </h1>
              <p [class]="body" i18n="@@claimOffer.other.body">
                You are signed in with an address the invitation was not sent to. To use the
                invitation, sign out and sign in with the address it was sent to. Or claim
                {{ vendor()?.name }} with this address as a normal claim, which we review first.
              </p>
              <div class="mt-6 flex flex-wrap gap-3">
                <button
                  aecButton
                  type="button"
                  [disabled]="signingOut()"
                  (click)="signOutAndRetry()"
                  i18n="@@claimOffer.other.signOut"
                >
                  Sign out and use the invitation
                </button>
                <a
                  aecButton
                  variant="secondary"
                  [routerLink]="['/vendors', vendor()?.slug ?? '', 'claim']"
                  i18n="@@claimOffer.other.normalClaim"
                >
                  Claim with this address
                </a>
              </div>
            }
            @case ('error') {
              <h1 #heading tabindex="-1" [class]="headline" i18n="@@claimOffer.error.headline">
                Something went wrong
              </h1>
              <p [class]="body" role="alert" i18n="@@claimOffer.error.body">
                We could not load your invitation. Check your connection and try again.
              </p>
              <button
                aecButton
                type="button"
                [class]="'mt-6'"
                (click)="load()"
                i18n="@@claimOffer.retry"
              >
                Try again
              </button>
            }
            @case ('loading') {
              <h1 [class]="headline" i18n="@@claimOffer.loading.headline">Your invitation</h1>
              <p [class]="body" role="status" i18n="@@claimOffer.loading.body">
                Loading your invitation…
              </p>
            }
            @default {
              <h1 [class]="headline" i18n="@@claimOffer.invite.headline">
                Claim {{ vendor()?.name }} on AEC Integrations
              </h1>
              <p [class]="body" i18n="@@claimOffer.invite.body">
                You were invited to manage this company's listing. Claiming is free. Every product
                starts on the Free plan.
              </p>
              <p [class]="body" i18n="@@claimOffer.invite.signIn">
                Continue, then sign in with the email address this invitation was sent to. You can
                use a one-time link, or a Microsoft, LinkedIn or Google account with that address.
              </p>
              <button
                aecButton
                type="button"
                [class]="'mt-6'"
                [disabled]="status() === 'starting'"
                (click)="onStart()"
              >
                @if (status() === 'starting') {
                  <span i18n="@@claimOffer.invite.pending">Continuing…</span>
                } @else {
                  <span i18n="@@claimOffer.invite.action">Continue</span>
                }
              </button>
            }
          }
        </div>
      </div>
    }
  `,
})
export class ClaimOfferPage {
  private readonly meta = inject(MetaService);
  private readonly api = inject(RequestsApi);
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);

  protected readonly headline = HEADLINE;
  protected readonly body = BODY;

  /** The link's token, read once. Kept in memory for the sign-in round trip. */
  protected readonly token = this.route.snapshot.queryParamMap.get('token');

  protected readonly status = signal<ClaimOfferStatus>(this.token ? 'loading' : 'no-token');
  protected readonly vendor = signal<{ name: string; slug: string } | null>(null);
  /** The signed-in, offered address, which the form locks. */
  protected readonly email = signal<string | null>(null);
  protected readonly signingOut = signal(false);

  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  constructor() {
    this.meta.setStaticPageMeta({
      title: $localize`:@@meta.claimOfferTitle:Your invitation to claim · AEC Integrations`,
      description: $localize`:@@meta.claimOfferDescription:Claim your company on AEC Integrations.`,
      canonical: canonicalUrl('/claims/offer'),
      noindex: true,
    });

    // Browser only: `afterNextRender` never runs during SSR.
    afterNextRender(() => {
      if (!this.token) return;
      // Drop the token from the address bar, through the Router so a cancelled
      // navigation cannot write it back (the confirm page's reasoning).
      void this.router.navigate([], {
        queryParams: { token: null },
        queryParamsHandling: 'merge',
        preserveFragment: true,
        replaceUrl: true,
      });
      void this.load();
    });

    effect(() => {
      const s = this.status();
      if (s === 'other' || s === 'not-found' || s === 'error') {
        this.heading()?.nativeElement.focus();
      }
    });
  }

  /** Ask the API what to show. A dead offer leaves for the company's claim page. */
  protected async load(): Promise<void> {
    if (!this.token) return;
    this.status.set('loading');
    try {
      const res = await this.api.peekClaimOffer(this.token);
      if (res.status === 'dead') {
        if (!res.vendor) {
          this.status.set('not-found');
          return;
        }
        await this.router.navigate(['/vendors', res.vendor.slug, 'claim'], {
          queryParams: { invitation: 'expired' },
          replaceUrl: true,
        });
        return;
      }
      this.vendor.set(res.vendor);
      if (res.signed_in_match === true) {
        const snapshot = await this.auth.sessionSnapshot();
        this.email.set(snapshot.email);
        this.status.set(snapshot.email ? 'form' : 'invite');
      } else if (res.signed_in_match === false) {
        this.status.set('other');
      } else {
        this.status.set('invite');
      }
    } catch {
      this.status.set('error');
    }
  }

  /** The button: record the press, then sign in and come back here. */
  protected async onStart(): Promise<void> {
    if (!this.token || this.status() === 'starting') return;
    this.status.set('starting');
    try {
      const res = await this.api.startClaimOffer(this.token);
      if (res.status === 'dead') {
        await this.load();
        return;
      }
    } catch {
      // The press is telemetry. A failed record never blocks the sign-in.
    }
    const back = `/claims/offer?token=${encodeURIComponent(this.token)}`;
    await this.router.navigate(['/auth/login'], { queryParams: { return: back } });
  }

  protected async signOutAndRetry(): Promise<void> {
    this.signingOut.set(true);
    try {
      await this.auth.signOut();
    } finally {
      this.signingOut.set(false);
    }
    this.email.set(null);
    await this.load();
  }

  /** A full load, so the portal's server-side gate reads the new seat. */
  protected openPortal(slug: string): void {
    this.document.location.assign(`/vendor/${encodeURIComponent(slug)}`);
  }
}
