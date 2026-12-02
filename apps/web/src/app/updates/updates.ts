/**
 * Updates page (`/updates`, AECI-536). A focused, first-party mailing-list signup
 * destination for LinkedIn posts and other external content — one action, no
 * popups. Reuses the whole existing lead-capture stack: the email Signal Form
 * validates against the shared `SubscribeSubmitSchema`, `LandingApi.subscribe`
 * POSTs same-origin to `/api/subscribe` (proxied to the private API Worker over
 * the service binding), UTM + referrer ride the body via `buildAttribution`, and
 * geo is enriched server-side on the trusted `LANDING_CF_HEADERS`. A genuine new
 * signup (`created:true`) fires the consent-gated `mailing_list_signup` PostHog
 * event tagged `source: 'updates_page'`.
 *
 * It deliberately does NOT reuse the shared `aec-mailing-list-signup` band: that
 * component's copy is fixed, its layout is a full-bleed band above the footer, and
 * its success state is an inline button-flip. This page needs its own focused copy,
 * a **visible** email label, and a success-panel swap ("You're on the list." + a
 * Browse-integrations CTA). Only the ~30 lines of form state-wiring are re-authored;
 * the actual transport/validation/analytics are shared.
 *
 * **Layout:** a two-column hero on the warm Bone band — the pitch (eyebrow,
 * headline, lede, and a short "what to expect" list) on the left, the signup card
 * on the right — so the wide band reads as one composition rather than a lone card
 * against empty space. It collapses to a single column below `lg` (the pitch stacks
 * above the card).
 *
 * **Redesign (AECI-1801, the `/about` recipe of AECI-1800).** The band is
 * `aec-bone-band`, the page's one Bone band, on the 1328px page wrap. The page is
 * all hero, so it has no white body band. The h1 is the Headline role (the global
 * h1 size) and the lede the `--t-20` role, as on `/about`. The card is the shared
 * `aecCard`, a white card on Bone as in the home hero and the mailing list band.
 * The field keeps `.aec-field-control` (the 3:1 edge and 44px height). The error
 * takes the shared `FIELD_ERROR_CLASS` (AECI-2015). The words, the fields, the
 * validation, the POST and the analytics event are unchanged.
 *
 * **Static + edge-cache / SSR-safe** (like `/about`): the SSR HTML is the static
 * form island and the POST only ever fires from a user action against the
 * non-cached `/api/*`, so the page stays visitor-state-neutral. It carries
 * `Cache-Tag: route:index` with a 24h edge / 1h browser TTL
 * (`ROUTE_CACHE_PATTERNS` + `cacheTagInputsForPath`), and is indexable, so
 * `setStaticPageMeta` sets title + description + canonical + OG (no `robots`).
 *
 * Light theme only (Stage 1). All strings authored with `i18n`/`$localize`; brand
 * rule: no em dashes.
 */
import { Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormField, form, submit, validateStandardSchema } from '@angular/forms/signals';

import { SubscribeSubmitSchema, type FoundVia, type SubscribeSubmit } from '@aeci/shared';

import { Analytics } from '../analytics/analytics';
import { canonicalUrl } from '../core/canonical';
import { MetaService } from '../core/meta.service';
import { FoundViaField } from '../shared/found-via/found-via-field';
import { LandingApi, buildAttribution } from '../shared/landing/landing-api';
import { isReplayedEvent } from '../core/event-replay';
import { AecIcon } from '../shared/icon/icon';
import { AecButton } from '../shared/button/button';
import { BoneBand } from '../shared/bone-band/bone-band';
import { AecCard } from '../shared/card/card';
import { AecEarlyInput } from '../shared/form-field/early-input';
import { FIELD_ERROR_CLASS } from '../shared/form-field/form-field-classes';

interface SubscribeModel {
  email: string;
  /** "How did you find AEC Integrations?" (AECI-1063). `''` = not answered. */
  found_via: '' | FoundVia;
  found_via_detail: string;
}

/** `subscribed` swaps the form for the success panel; `exists` / `error` stay
 *  inline beneath the form so the visitor can retry or try another address. */
type SubscribeStatus = 'idle' | 'subscribed' | 'exists' | 'error';

@Component({
  selector: 'app-updates',
  imports: [
    AecButton,
    AecCard,
    AecIcon,
    BoneBand,
    RouterLink,
    FormField,
    AecEarlyInput,
    FoundViaField,
  ],
  template: `
    <div class="bg-(--surface-base) text-(--text-primary)">
      <!-- The page's one Bone band, as on /about. The page is all hero. -->
      <aec-bone-band>
        <section>
          <!-- Two-column hero: the pitch on the left, the signup card on the
               right, so the wide band reads as one composition instead of a lone
               card against empty space. Collapses to a single column below lg
               (the pitch stacks above the card). -->
          <div class="grid gap-12 lg:grid-cols-2 lg:items-center lg:gap-16">
            <div class="max-w-xl">
              <p class="aec-overline text-(--text-secondary)" i18n="@@app.updates.eyebrow">
                Mailing list
              </p>
              <h1 class="mt-4 text-(--text-primary)" i18n="@@app.updates.headline">
                Get AEC Integrations updates
              </h1>
              <p
                class="mt-6 text-t-20 leading-normal text-(--text-secondary)"
                i18n="@@app.updates.body"
              >
                Occasional updates as AEC Integrations grows. Here's what to expect:
              </p>

              <!-- "What to expect" list. Fills the left column and reinforces the
                   value before the ask; the check glyph is aria-hidden (the text
                   carries the meaning). role="list" restores list semantics under
                   the Tailwind list-style reset (as in home-credibility-strip). -->
              <ul role="list" class="mt-8 flex flex-col gap-4">
                @for (item of expectations; track item.id) {
                  <li class="flex items-start gap-3">
                    <span class="mt-1 flex shrink-0 text-(--accent-primary)">
                      <aec-icon name="check" decorative [size]="5" />
                    </span>
                    <span class="text-t-16 leading-relaxed text-(--text-secondary)">{{
                      item.text
                    }}</span>
                  </li>
                }
              </ul>
            </div>

            <!-- Signup card. A stable bordered container whose inner content swaps
                 form <-> success panel, so the surrounding layout does not shift. -->
            <div aecCard class="p-8 lg:p-12">
              @if (subscribed()) {
                <div>
                  <h2 #successHeading tabindex="-1" class="text-(--text-primary) outline-none">
                    <span
                      class="block text-t-36 leading-[1.1] tracking-[-0.02em]"
                      i18n="@@app.updates.success.headline"
                      >You're on the list.</span
                    >
                  </h2>
                  <p
                    class="mt-3 text-t-16 leading-relaxed text-(--text-secondary)"
                    i18n="@@app.updates.success.body"
                  >
                    We'll send occasional updates as AEC Integrations develops.
                  </p>
                  <a
                    aecButton
                    routerLink="/products"
                    class="mt-6"
                    i18n="@@app.updates.success.browse"
                  >
                    Browse integrations
                  </a>
                </div>
              } @else {
                <form method="dialog" novalidate (submit)="onSubmit($event)">
                  <label
                    class="block font-label text-t-14 text-(--text-primary)"
                    for="updates-email"
                    i18n="@@app.updates.email.label"
                    >Email address</label
                  >
                  <div class="mt-2 flex flex-wrap gap-3">
                    <input
                      id="updates-email"
                      type="email"
                      autocomplete="email"
                      [formField]="form.email"
                      (input)="onEmailEdit()"
                      i18n-placeholder="@@app.updates.email.placeholder"
                      placeholder="you@yourfirm.com"
                      [attr.aria-invalid]="emailErrorShown() ? 'true' : null"
                      [attr.aria-describedby]="emailErrorShown() ? 'updates-email-error' : null"
                      class="aec-field-control min-w-0 flex-1 basis-60 rounded-control border bg-(--surface-base) px-4 py-2 text-t-16 text-(--text-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                    />
                    <button aecButton type="submit" [disabled]="submitDisabled()">
                      @if (form().submitting()) {
                        <span i18n="@@app.updates.submitting">Joining…</span>
                      } @else {
                        <span i18n="@@app.updates.submit">Join the mailing list</span>
                      }
                    </button>
                  </div>

                  @if (emailErrorShown()) {
                    <p
                      id="updates-email-error"
                      [class]="emailErrorClass"
                      role="alert"
                      i18n="@@app.updates.email.error"
                    >
                      Enter a valid email address.
                    </p>
                  }

                  <!-- The optional "How did you find us?" question (AECI-1063).
                       Same POST as the email, never blocks the submit. -->
                  <aec-found-via-field
                    class="mt-6"
                    idPrefix="updates-found-via"
                    [value]="form.found_via().value()"
                    (valueChange)="form.found_via().value.set($event)"
                    [detail]="form.found_via_detail().value()"
                    (detailChange)="form.found_via_detail().value.set($event)"
                  />

                  <!-- Inline non-terminal notices. Kept in the DOM so the polite
                       live region announces on change. -->
                  <p class="mt-3 text-t-14 text-(--text-primary)" role="status" aria-live="polite">
                    @switch (status()) {
                      @case ('exists') {
                        <span i18n="@@app.updates.status.exists">You're already on the list.</span>
                      }
                      @case ('error') {
                        <span i18n="@@app.updates.status.error"
                          >Something went wrong. Please try again.</span
                        >
                      }
                    }
                  </p>
                </form>
              }
            </div>
          </div>
        </section>
      </aec-bone-band>
    </div>
  `,
})
export class UpdatesPage {
  private readonly meta = inject(MetaService);
  private readonly api = inject(LandingApi);
  private readonly analytics = inject(Analytics);

  /** The left-column "what to expect" list. Static copy authored with `$localize`
   *  (the same TS-side i18n idiom as `home-credibility-strip`), rendered through a
   *  single `@for` so the check glyph markup isn't repeated. Derived from the
   *  approved lead-capture copy (expand the directory, comparison + confirmation,
   *  no spam). No em dashes (brand rule). */
  protected readonly expectations = [
    {
      id: 'integrations',
      text: $localize`:@@app.updates.expect.integrations:New integrations as we expand the directory`,
    },
    {
      id: 'features',
      text: $localize`:@@app.updates.expect.features:Comparison and vendor confirmation features as they ship`,
    },
    {
      id: 'spam',
      text: $localize`:@@app.updates.expect.spam:No spam, unsubscribe anytime`,
    },
  ];

  private readonly model = signal<SubscribeModel>({
    email: '',
    found_via: '',
    found_via_detail: '',
  });
  protected readonly form = form(this.model, (p) =>
    validateStandardSchema(p, SubscribeSubmitSchema),
  );

  protected readonly status = signal<SubscribeStatus>('idle');
  protected readonly subscribed = computed(() => this.status() === 'subscribed');

  /** The shared field error look (AECI-2015), so a change to `FIELD_ERROR_CLASS`
   *  reaches this error too. `mt-2` is the gap under the field row. */
  protected readonly emailErrorClass = `${FIELD_ERROR_CLASS} mt-2`;

  /** Inline email error shows only once the field has been touched (blur/submit). */
  protected readonly emailErrorShown = computed(
    () => this.form.email().touched() && Boolean(this.form.email().getError('standardSchema')),
  );

  protected readonly submitDisabled = computed(
    () => this.form().invalid() || this.form().submitting(),
  );

  /** On a successful signup the form is replaced by the confirmation panel; move
   *  focus to its heading so keyboard + screen-reader users land on the result
   *  (the just-clicked submit button has left the DOM). The effect depends on both
   *  `subscribed()` and the `viewChild`, so it re-runs on the render pass where the
   *  heading exists. No-op during SSR (status stays `idle`, no interaction). */
  private readonly successHeading = viewChild<ElementRef<HTMLElement>>('successHeading');

  constructor() {
    this.meta.setStaticPageMeta({
      title: $localize`:@@meta.updatesTitle:Get updates · AEC Integrations`,
      description: $localize`:@@meta.updatesDescription:Join the AEC Integrations mailing list for occasional updates as we expand the directory and build comparison and vendor confirmation features.`,
      canonical: canonicalUrl('/updates'),
    });

    effect(() => {
      if (this.subscribed()) this.successHeading()?.nativeElement.focus();
    });
  }

  protected async onSubmit(event: Event): Promise<void> {
    if (isReplayedEvent(event)) return; // a replayed early press is dropped (AECI-1919)
    event.preventDefault();
    this.status.set('idle');
    await submit(this.form, async (f) => {
      try {
        const result = await this.api.subscribe(this.buildSubscribe(f().value()));
        this.status.set(result.created ? 'subscribed' : 'exists');
        if (result.created) {
          // Consent-gated + fire-and-forget conversion event (AECI-326). Only a
          // genuine new signup counts; an already-listed email does not.
          this.analytics.mailingListSignup({
            source: 'updates_page',
            found_via: f().value().found_via || null,
          });
        }
      } catch {
        // Retryable notice, not a ValidationError (which would disable submit).
        this.status.set('error');
      }
      return undefined;
    });
  }

  /** Editing the address clears a stale `exists`/`error` notice so a follow-up
   *  address can be submitted cleanly. */
  protected onEmailEdit(): void {
    if (this.status() !== 'idle' && this.status() !== 'subscribed') this.status.set('idle');
  }

  private buildSubscribe(v: SubscribeModel): SubscribeSubmit {
    const { utm_source, utm_medium, utm_campaign, referrer } = buildAttribution();
    return {
      email: v.email.trim(),
      utm_source,
      utm_medium,
      utm_campaign,
      referrer,
      found_via: v.found_via,
      found_via_detail: v.found_via_detail.trim(),
    };
  }
}
