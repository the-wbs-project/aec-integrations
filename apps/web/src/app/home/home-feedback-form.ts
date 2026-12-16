import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { FormField, form, submit, validateStandardSchema } from '@angular/forms/signals';

import {
  FeedbackSubmitSchema,
  type FeedbackSubmit,
  type FoundVia,
  type SubscribeSubmit,
} from '@aeci/shared';

import { AecButton } from '../shared/button/button';
import { FoundViaField } from '../shared/found-via/found-via-field';
import { LandingApi, buildAttribution } from '../shared/landing/landing-api';
import { isReplayedEvent } from '../core/event-replay';
import { AecEarlyInput } from '../shared/form-field/early-input';
import { AecConsentBox } from '../shared/form-field/consent-box';
import { FIELD_ERROR_CLASS, FIELD_LABEL_CLASS } from '../shared/form-field/form-field-classes';

/** Standard-schema-validated subset of the feedback form. Only `features` /
 *  `tools` live in the Signal Forms model so `FeedbackSubmitSchema`'s `.refine`
 *  ("at least one of features or tools") drives validity. `email` (optional) and
 *  `subscribed` are held as standalone signals and merged at submit — mirroring
 *  `reviews/review-form.ts`, and sidestepping the empty-string-vs-`.email()` trap
 *  an optional email field in the model would hit. */
interface FeedbackModel {
  features: string;
  tools: string;
  /** "How did you find AEC Integrations?" (AECI-1063). `''` = not answered. */
  found_via: '' | FoundVia;
  found_via_detail: string;
}

/** Loose check for the OPTIONAL feedback email — present-but-invalid blocks submit,
 *  empty is fine. The server schemas are the real validators; this is the client
 *  guard, mirroring `review-form`'s manual `parseYears`. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The "suggest a tool / share feedback" form body (AECI-275), ported from the
 * legacy `apps/landing` feedback modal. A standalone component — like
 * `requests/request-form-body.ts` — so it is testable in isolation and so
 * `HomeFeedbackDialog` can `@defer` it (BrnDialog shell stays thin; the form +
 * its second Zod schema load only when the dialog opens).
 *
 * Posts `POST /api/feedback` (`LandingApi`). Parity with the landing: when the
 * visitor ticks the mailing-list opt-in AND gives an email, we ALSO best-effort
 * `POST /api/subscribe` so the opt-in lands in `mailing_list` (the feedback row
 * only records the `subscribed` flag, it doesn't create a list entry). UTM /
 * referrer ride the body via `buildAttribution`; geo is enriched server-side on
 * trusted headers by the SSR proxy. Emits `done` on a successful submit so the
 * host dialog can close.
 *
 * The two field errors are not `role="alert"` (AECI-1859). The email one appeared on
 * the first keystroke and cut into the typing. The "at least one" one appeared when the
 * visitor left a box, so it spoke while they were on the next field. Each control's
 * `aria-describedby` reads its error, and the send failure stays the one alert.
 */
@Component({
  selector: 'aec-home-feedback-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [AecButton, FormField, AecEarlyInput, AecConsentBox, FoundViaField],
  template: `
    @if (submitted()) {
      <p
        class="rounded-panel border border-(--border-default) bg-(--accent-warm) px-4 py-3 text-sm font-semibold text-(--text-primary)"
        role="status"
        aria-live="polite"
        i18n="@@home.feedback.status.success"
      >
        Thanks. We read every suggestion.
      </p>
    } @else {
      <form method="dialog" class="flex flex-col gap-6" novalidate (submit)="onSubmit($event)">
        <!-- Feature ideas -->
        <div class="flex flex-col gap-2">
          <label
            for="home-feedback-features"
            [class]="labelClass"
            i18n="@@home.feedback.features.label"
            >Features to build</label
          >
          <textarea
            id="home-feedback-features"
            rows="3"
            [formField]="form.features"
            i18n-placeholder="@@home.feedback.features.placeholder"
            placeholder="What capabilities would help your work?"
            [attr.aria-invalid]="atLeastOneError() ? 'true' : null"
            [attr.aria-describedby]="atLeastOneError() ? 'home-feedback-fields-error' : null"
            class="w-full resize-y aec-field-control rounded-control border bg-(--surface-base) px-4 py-2 text-t-16 text-(--text-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
          ></textarea>
        </div>

        <!-- Tool ideas -->
        <div class="flex flex-col gap-2">
          <label for="home-feedback-tools" [class]="labelClass" i18n="@@home.feedback.tools.label"
            >Tools to cover</label
          >
          <textarea
            id="home-feedback-tools"
            rows="3"
            [formField]="form.tools"
            i18n-placeholder="@@home.feedback.tools.placeholder"
            placeholder="Which AEC tools should we add? e.g. Procore, Bluebeam, Revit"
            [attr.aria-invalid]="atLeastOneError() ? 'true' : null"
            [attr.aria-describedby]="atLeastOneError() ? 'home-feedback-fields-error' : null"
            class="w-full resize-y aec-field-control rounded-control border bg-(--surface-base) px-4 py-2 text-t-16 text-(--text-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
          ></textarea>
        </div>

        @if (atLeastOneError()) {
          <p
            id="home-feedback-fields-error"
            [class]="'-mt-2 ' + errorClass"
            i18n="@@home.feedback.fields.error"
          >
            Add at least one feature or tool.
          </p>
        }

        <!-- Email (optional) -->
        <div class="flex flex-col gap-2">
          <label for="home-feedback-email" [class]="labelClass" i18n="@@home.feedback.email.label"
            >Email (optional)</label
          >
          <input
            id="home-feedback-email"
            type="email"
            autocomplete="email"
            [value]="email()"
            (input)="onEmailInput($event)"
            i18n-placeholder="@@home.feedback.email.placeholder"
            placeholder="you@yourfirm.com"
            [attr.aria-invalid]="emailInvalid() ? 'true' : null"
            [attr.aria-describedby]="emailInvalid() ? 'home-feedback-email-error' : null"
            class="w-full aec-field-control rounded-control border bg-(--surface-base) px-4 py-2 text-t-16 text-(--text-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
          />
          @if (emailInvalid()) {
            <p
              id="home-feedback-email-error"
              [class]="errorClass"
              i18n="@@home.feedback.email.error"
            >
              Enter a valid email address.
            </p>
          }
        </div>

        <!-- The optional "How did you find us?" question (AECI-1063). -->
        <aec-found-via-field
          idPrefix="home-feedback-found-via"
          [value]="form.found_via().value()"
          (valueChange)="form.found_via().value.set($event)"
          [detail]="form.found_via_detail().value()"
          (detailChange)="form.found_via_detail().value.set($event)"
        />

        <!-- Mailing-list opt-in -->
        <label class="flex items-center gap-3 text-sm text-(--text-secondary)">
          <input
            type="checkbox"
            aecConsent
            [checked]="subscribed()"
            (change)="onSubscribedChange($event)"
            class="size-4 rounded-(--radius-sm) border-(--border-strong) text-(--accent-primary) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
          />
          <span i18n="@@home.feedback.optin">Email me launch updates too</span>
        </label>

        <div class="flex items-center gap-4">
          <button aecButton type="submit" [disabled]="submitDisabled()">
            @if (form().submitting()) {
              <span i18n="@@home.feedback.submitting">Sending…</span>
            } @else {
              <span i18n="@@home.feedback.submit">Send feedback</span>
            }
          </button>
        </div>

        @if (submitFailed()) {
          <p
            class="text-sm font-semibold text-(--text-primary)"
            role="alert"
            aria-live="polite"
            i18n="@@home.feedback.status.error"
          >
            Something went wrong. Please try again.
          </p>
        }
      </form>
    }
  `,
})
export class HomeFeedbackForm {
  /** A field's inline error: the shared recipe (AECI-1984). */
  protected readonly errorClass = FIELD_ERROR_CLASS;
  private readonly api = inject(LandingApi);

  /** Emitted on a successful submit so the host dialog can close. */
  readonly done = output<void>();

  private readonly model = signal<FeedbackModel>({
    features: '',
    tools: '',
    found_via: '',
    found_via_detail: '',
  });
  protected readonly form = form(this.model, (p) =>
    validateStandardSchema(p, FeedbackSubmitSchema),
  );

  /** Standalone optional fields (see `FeedbackModel`). */
  protected readonly email = signal('');
  /** The shared field label (AECI-1850). */
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly subscribed = signal(false);

  protected readonly submitted = signal(false);
  protected readonly submitFailed = signal(false);

  /** The `.refine` ("at least one of features/tools") error, shown once either
   *  field is touched so a pristine form doesn't shout. */
  protected readonly atLeastOneError = computed(
    () =>
      (this.form.features().touched() || this.form.tools().touched()) &&
      Boolean(this.form.features().getError('standardSchema')),
  );

  /** Present-but-invalid optional email. */
  protected readonly emailInvalid = computed(() => {
    const v = this.email().trim();
    return v !== '' && !EMAIL_RE.test(v);
  });

  protected readonly submitDisabled = computed(
    () => this.form().invalid() || this.emailInvalid() || this.form().submitting(),
  );

  protected onEmailInput(event: Event): void {
    this.email.set((event.target as HTMLInputElement).value);
  }

  protected onSubscribedChange(event: Event): void {
    this.subscribed.set((event.target as HTMLInputElement).checked);
  }

  protected async onSubmit(event: Event): Promise<void> {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    this.submitFailed.set(false);
    await submit(this.form, async (f) => {
      try {
        await this.api.submitFeedback(this.buildFeedback(f().value()));
        // Parity with the landing: the feedback row only flags `subscribed`; the
        // opt-in itself lands in `mailing_list` via a best-effort piggyback.
        const email = this.email().trim();
        if (this.subscribed() && email) {
          void this.api.subscribe(this.buildSubscribe(email, f().value())).catch(() => undefined);
        }
        this.submitted.set(true);
        this.done.emit();
      } catch {
        // Retryable notice, not a ValidationError (which would disable submit).
        this.submitFailed.set(true);
      }
      return undefined;
    });
  }

  private buildFeedback(v: FeedbackModel): FeedbackSubmit {
    const email = this.email().trim();
    const { referrer } = buildAttribution();
    return {
      features: v.features.trim() || undefined,
      tools: v.tools.trim() || undefined,
      ...(email ? { email } : {}),
      subscribed: this.subscribed(),
      referrer,
      found_via: v.found_via,
      found_via_detail: v.found_via_detail.trim(),
    };
  }

  /** The opt-in piggyback forwards the same answer, so the `mailing_list` row
   *  carries it too (AECI-1063). */
  private buildSubscribe(email: string, v: FeedbackModel): SubscribeSubmit {
    const { utm_source, utm_medium, utm_campaign, referrer } = buildAttribution();
    return {
      email,
      utm_source,
      utm_medium,
      utm_campaign,
      referrer,
      found_via: v.found_via,
      found_via_detail: v.found_via_detail.trim(),
    };
  }
}
