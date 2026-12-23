import { HttpClient } from '@angular/common/http';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import type { AcceptSeatInviteResponse, SeatInvitePreview } from '@aeci/shared';

import { MetaService } from '../core/meta.service';
import { RouteFocus, focusIsLost } from '../core/route-focus';
import { canonicalUrl } from '../core/canonical';
import { AecButton } from '../shared/button/button';
import { AecCard } from '../shared/card/card';
import { readVendorApiError } from './vendor-api-error';

type InviteState =
  | 'loading'
  | 'ready'
  | 'blocked'
  | 'conflict'
  | 'suspended'
  | 'loginUnverified'
  | 'error';

/**
 * `/vendor/invite/:token` — where a seat invite is redeemed (AECI-664 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a).
 *
 * ── WHY IT IS NOT INSIDE THE PORTAL SHELL ───────────────────────────────────
 * Everything under `/vendor/:vendorSlug` is behind `vendorMeResolver`, which
 * renders a 404 for anyone `requireVendor()` rejects. The person redeeming an
 * invite is BY DEFINITION not a vendor admin yet, so mounting this there would
 * 404 exactly the audience it exists for. It is a sibling route registered
 * BEFORE `:vendorSlug` in `vendor.routes.ts`, so the literal `invite` segment
 * can never be captured as a vendor slug.
 *
 * It stays under `/vendor/` rather than at the top level so the worker-level
 * anon gate (`server-runtime.ts` `isVendorPath`) still bounces a signed-out
 * visitor to `/auth/login?return=<this path>` — which is the flow, not a
 * side-effect: they arrive from an email, sign in as themselves, and come back
 * here with the token intact (`safeReturnPath` preserves the whole path).
 *
 * ── CONFIRM, THEN POST ──────────────────────────────────────────────────────
 * The GET only previews. Mail scanners, link-preview bots and corporate URL
 * rewriters all fetch what they are sent, so a link that redeemed on GET would
 * be spent by the invitee's own security appliance before they ever clicked.
 * The redeem is a POST behind a real button — the `/unsubscribe` discipline
 * (AECI-537).
 *
 * Browser-only work: the preview fetch runs in `afterNextRender`, so SSR paints
 * the loading state and no invite data is ever baked into a cached response
 * (the portal paths are `private, no-store` anyway, but the rule holds).
 */
@Component({
  selector: 'aec-vendor-invite-page',
  imports: [AecButton, AecCard],
  host: { class: 'block' },
  template: `
    <!-- AECI-1809: a focused flow. One white card on a 36rem column, the h1 at its
         global size, the shared button. -->
    <div class="mx-auto w-full max-w-xl px-6 py-16">
      <section #card aecCard class="p-6">
        @switch (state()) {
          @case ('loading') {
            <!-- AECI-2009: an h1 while the invite loads, so focus after a navigation lands
                 on a heading, not on <main> (core/route-focus.ts). -->
            <h1 i18n="@@vendor.invite.loading.title">Your invite</h1>
            <p
              class="mt-3 text-t-14 text-(--text-secondary)"
              role="status"
              i18n="@@vendor.invite.loading"
            >
              Checking your invite…
            </p>
          }
          @case ('ready') {
            <h1 i18n="@@vendor.invite.title">Join your team on AEC Integrations</h1>
            <p class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)">
              <ng-container i18n="@@vendor.invite.body.lead"
                >You've been invited to help manage</ng-container
              >
              <strong class="text-(--text-primary)">{{ preview()?.vendor_name }}</strong>
              <ng-container i18n="@@vendor.invite.body.tail"
                >. Accepting adds your account to the vendor's team.</ng-container
              >
            </p>
            <button aecButton type="button" class="mt-6" [disabled]="busy()" (click)="accept()">
              @if (busy()) {
                <span i18n="@@vendor.invite.accepting">Joining…</span>
              } @else {
                <span i18n="@@vendor.invite.accept">Accept invite</span>
              }
            </button>
          }
          @case ('blocked') {
            <h1 i18n="@@vendor.invite.blocked.title">This invite can't be used</h1>
            <p class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)">{{ blockedCopy() }}</p>
          }
          @case ('conflict') {
            <h1 i18n="@@vendor.invite.conflict.title">This account can't join this team</h1>
            <p
              class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)"
              i18n="@@vendor.invite.conflict.body"
            >
              The account you are signed in with already holds a seat at another company, or is an
              AEC Integrations staff account. One account can hold a seat at only one company.
            </p>
            <p
              class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)"
              i18n="@@vendor.invite.conflict.action"
            >
              Ask whoever invited you to send the invite to a different email address. Then sign
              out, and sign back in with that address to accept it.
            </p>
          }
          @case ('suspended') {
            <h1 i18n="@@vendor.invite.suspended.title">This company's account is suspended</h1>
            <p
              class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)"
              i18n="@@vendor.invite.suspended.body"
            >
              No one can join this team while the account is suspended. Your invite stays valid. Try
              this link again later, or ask whoever invited you when the suspension ends.
            </p>
          }
          @case ('loginUnverified') {
            <h1 i18n="@@vendor.invite.loginUnverified.title">We could not add you to this team</h1>
            <p
              class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)"
              i18n="@@vendor.invite.loginUnverified.body"
            >
              We could not confirm one of the sign-in methods on your account. Nothing was changed.
              Email
              <a
                [href]="supportMailto"
                class="font-semibold text-(--text-primary) underline decoration-(--border-strong) underline-offset-4"
                >{{ supportEmail }}</a
              >
              from this address and we will fix it.
            </p>
          }
          @case ('error') {
            <h1 i18n="@@vendor.invite.error.title">We couldn't load this invite</h1>
            <p
              class="mt-3 text-t-14 leading-[1.6] text-(--text-secondary)"
              i18n="@@vendor.invite.error.body"
            >
              The link may be wrong or expired. Ask whoever invited you to send a new one.
            </p>
          }
        }
      </section>
    </div>
  `,
})
export class VendorInvitePage {
  private readonly http = inject(HttpClient);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly meta = inject(MetaService);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly routeFocus = inject(RouteFocus);
  private readonly card = viewChild.required<ElementRef<HTMLElement>>('card');

  private readonly token = this.route.snapshot.paramMap.get('token');

  protected readonly preview = signal<SeatInvitePreview | null>(null);
  protected readonly state = signal<InviteState>('loading');

  /**
   * Change what the card shows without dropping the reader's focus (AECI-2009). Each
   * state renders its own `h1`, so a switch unmounts the element that held focus: the
   * loading `h1`, which `RouteFocus` focused after a client navigation, or the Accept
   * button. When focus was in the card and is lost after the render, it moves to the
   * new `h1`, so a screen reader announces the result. Focus that was elsewhere (a
   * fresh page load leaves it on the body) is left alone.
   */
  private setState(next: InviteState): void {
    const held = this.card().nativeElement.contains(this.document.activeElement);
    this.state.set(next);
    if (!held) return;
    afterNextRender(
      {
        read: () => {
          if (focusIsLost(this.document)) this.routeFocus.focusPage();
        },
      },
      { injector: this.injector },
    );
  }

  /** The support inbox (not translated). One value for the label and the `mailto:`. */
  protected readonly supportEmail = 'support@aecintegrations.com';
  protected readonly supportMailto = `mailto:${this.supportEmail}`;
  protected readonly busy = signal(false);

  constructor() {
    this.meta.setStaticPageMeta({
      title: $localize`:@@meta.vendorInviteTitle:Accept your invite · AEC Integrations`,
      description: $localize`:@@meta.vendorInviteDescription:Accept an invitation to manage a vendor listing on AEC Integrations.`,
      canonical: canonicalUrl('/vendor'),
      noindex: true,
    });

    afterNextRender(() => void this.load());
  }

  /**
   * Copy per refusal reason. `email_mismatch` is the one that has to be
   * actionable rather than merely accurate: it is the likeliest failure (someone
   * already signed in as a personal account), and the fix — sign out, sign in as
   * the invited address — is not something a generic message would tell them.
   */
  protected blockedCopy(): string {
    switch (this.preview()?.reason) {
      case 'email_mismatch':
        return $localize`:@@vendor.invite.blocked.mismatch:This invite was sent to ${this.preview()?.email}:email:. Sign out and sign back in with that address to accept it.`;
      case 'expired':
        return $localize`:@@vendor.invite.blocked.expired:This invite has expired. Ask whoever invited you to send a new one.`;
      case 'revoked':
        return $localize`:@@vendor.invite.blocked.revoked:This invite was withdrawn.`;
      case 'accepted':
        return $localize`:@@vendor.invite.blocked.accepted:This invite has already been used.`;
      default:
        return $localize`:@@vendor.invite.blocked.generic:This invite is no longer valid.`;
    }
  }

  private async load(): Promise<void> {
    if (!this.token) {
      this.setState('error');
      return;
    }
    try {
      const body = await firstValueFrom(
        this.http.get<SeatInvitePreview>(`/api/seat-invites/${encodeURIComponent(this.token)}`),
      );
      this.preview.set(body);
      this.setState(body.redeemable ? 'ready' : 'blocked');
    } catch {
      this.setState('error');
    }
  }

  protected async accept(): Promise<void> {
    if (!this.token || this.busy()) return;
    this.busy.set(true);
    try {
      const body = await firstValueFrom(
        this.http.post<AcceptSeatInviteResponse>(
          `/api/seat-invites/${encodeURIComponent(this.token)}/accept`,
          {},
        ),
      );
      // Land them where the seat actually is. A full navigation rather than a
      // router hop: the session's role has just changed server-side, and the
      // portal's own resolver has to re-run against the new one.
      await this.router.navigateByUrl(`/vendor/${body.vendor_slug}/overview`);
    } catch (err) {
      // A 409 GRANT_CONFLICT (AECI-1109) is the one refusal the preview cannot
      // describe: the invite is fine, the redeeming ACCOUNT is not. It is a site
      // admin, or already holds another vendor's seat (§11a, `routes/seat-invites.ts`).
      // Re-reading the preview would say "redeemable" and fall through to the
      // generic error, so it gets its own state and never re-reads.
      const info = readVendorApiError(err);
      if (info?.status === 409 && info.code === 'GRANT_CONFLICT') {
        this.setState('conflict');
        return;
      }
      // AECI-1623: the invite is fine and survives a lift, and a new one would be refused
      // the same way, so this gets its own state too. It does not re-read either.
      if (info?.status === 409 && info.code === 'VENDOR_SUSPENDED') {
        this.setState('suspended');
        return;
      }
      // AECI-2405: the account has a sign-in method we could not confirm. The invite is
      // fine and still pending, and a re-read would say "redeemable", so this gets its
      // own state. The fix is ours (the runbook), so the copy sends them to support.
      if (info?.status === 403 && info.code === 'ACCOUNT_LOGIN_UNVERIFIED') {
        this.setState('loginUnverified');
        return;
      }
      // Re-read rather than guessing: the server knows WHICH refusal this was,
      // and the reason drives the copy.
      await this.load();
      if (this.state() === 'ready') this.setState('error');
    } finally {
      this.busy.set(false);
    }
  }
}
