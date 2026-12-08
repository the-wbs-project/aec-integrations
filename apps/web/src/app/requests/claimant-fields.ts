import { Component, computed, input } from '@angular/core';
import { isFreeEmailAddress } from '@aeci/shared/free-email-domains';
import { type FieldTree, FormField } from '@angular/forms/signals';

import {
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../shared/form-field/form-field-classes';
import { AecEarlyInput } from '../shared/form-field/early-input';

/**
 * The claim form's identity fields (AECI-847, AECI-1293): name, title, LinkedIn
 * profile, work email and the company's legal name (title and legal name AECI-1617,
 * counsel Q11). The title replaced "Your role at the company" (AECI-1649), which asked
 * for the same thing. The legal name comes last, so the company sits right above the terms box
 * that says "the company named above". Extracted from `RequestFormBody` so the claim page, the claim drawer
 * and step 2 of the claim dialog (`shared/claim-dialog/`) render the same fields
 * with the same validation (`ClaimFormSchema`, the LinkedIn host allowlist) and the
 * same copy. The host form owns the model and the schema; this only renders.
 *
 * The email field carries an advisory work-email notice: a free mailbox address
 * (`@aeci/shared/free-email-domains`) is accepted but slower to confirm, so the form
 * asks for a work address without blocking the claim.
 *
 * `idPrefix` keeps the ids unique when two forms could share a page. The claim page
 * and drawer keep the shipped `claim` prefix, so `#claim-name` and friends are unchanged.
 *
 * The field errors are not `role="alert"` (AECI-1859): a press reveals them together,
 * and a screen reader would speak only the last. The host focuses the first bad field
 * after the render, and that field's `aria-describedby` reads its error.
 */
@Component({
  selector: 'aec-claimant-fields',
  imports: [FormField, AecEarlyInput],
  host: { class: 'block space-y-6' },
  template: `
    <div class="space-y-2">
      <label
        [attr.for]="idPrefix() + '-name'"
        [class]="labelClass"
        i18n="@@requests.claim.name.label"
      >
        Your name
      </label>
      <input
        [id]="idPrefix() + '-name'"
        type="text"
        autocomplete="name"
        [formField]="name()"
        [attr.aria-invalid]="name()().touched() && name()().invalid() ? 'true' : null"
        [attr.aria-describedby]="showError(name()) ? idPrefix() + '-name-error' : null"
        [class]="inputClass"
      />
      @if (showError(name())) {
        <p
          [id]="idPrefix() + '-name-error'"
          [class]="errorClass"
          i18n="@@requests.claim.name.error"
        >
          Your name is required.
        </p>
      }
    </div>

    <div class="space-y-2">
      <label
        [attr.for]="idPrefix() + '-title'"
        [class]="labelClass"
        i18n="@@requests.claim.title.label"
      >
        Title
      </label>
      <input
        [id]="idPrefix() + '-title'"
        type="text"
        autocomplete="organization-title"
        [formField]="title()"
        [attr.aria-invalid]="title()().touched() && title()().invalid() ? 'true' : null"
        [attr.aria-describedby]="showError(title()) ? idPrefix() + '-title-error' : null"
        [class]="inputClass"
      />
      @if (showError(title())) {
        <p
          [id]="idPrefix() + '-title-error'"
          [class]="errorClass"
          i18n="@@requests.claim.title.error"
        >
          Your title is required.
        </p>
      }
    </div>

    <div class="space-y-2">
      <label
        [attr.for]="idPrefix() + '-linkedin'"
        [class]="labelClass"
        i18n="@@requests.claim.linkedin.label"
      >
        LinkedIn profile
        <span class="font-normal normal-case text-(--text-tertiary)">(optional)</span>
      </label>
      <input
        [id]="idPrefix() + '-linkedin'"
        type="url"
        inputmode="url"
        autocomplete="url"
        i18n-placeholder="@@requests.claim.linkedin.placeholder"
        placeholder="https://www.linkedin.com/in/your-profile"
        [formField]="linkedin()"
        [attr.aria-invalid]="linkedin()().touched() && linkedin()().invalid() ? 'true' : null"
        [attr.aria-describedby]="
          showError(linkedin())
            ? idPrefix() + '-linkedin-hint ' + idPrefix() + '-linkedin-error'
            : idPrefix() + '-linkedin-hint'
        "
        [class]="inputClass"
      />
      <p
        [id]="idPrefix() + '-linkedin-hint'"
        class="text-xs text-(--text-secondary)"
        i18n="@@requests.claim.linkedin.hint"
      >
        Adding your profile is the fastest way for us to confirm you work here.
      </p>
      @if (showError(linkedin())) {
        <p
          [id]="idPrefix() + '-linkedin-error'"
          [class]="errorClass"
          i18n="@@requests.claim.linkedin.error"
        >
          Enter a LinkedIn profile URL, starting with https://www.linkedin.com/in/
        </p>
      }
    </div>

    <div class="space-y-2">
      <label
        [attr.for]="idPrefix() + '-email'"
        [class]="labelClass"
        i18n="@@requests.claim.email.label"
      >
        Your work email
      </label>
      <input
        [id]="idPrefix() + '-email'"
        type="email"
        inputmode="email"
        autocomplete="email"
        [formField]="email()"
        [attr.aria-invalid]="email()().touched() && email()().invalid() ? 'true' : null"
        [attr.aria-describedby]="emailDescribedBy()"
        [class]="lockedInputClass"
      />
      @if (emailLocked()) {
        <p
          [id]="idPrefix() + '-email-locked'"
          class="text-xs text-(--text-secondary)"
          i18n="@@requests.claim.email.locked"
        >
          Your invitation is for this address, so it cannot be changed here.
        </p>
      }
      <!-- Work-email nudge (VENDOR_PROGRAM_PAGE_SPEC.md §15.2). Advisory: the claim
           still submits. The live region exists from first render so the notice is
           announced when it appears, without the interruption of role="alert". -->
      <div aria-live="polite">
        @if (personalEmail()) {
          <p
            [id]="idPrefix() + '-email-personal'"
            class="rounded-panel bg-(--accent-warm) px-3 py-2 text-xs text-(--accent-secondary-deep)"
            i18n="@@requests.claim.email.personal"
          >
            This looks like a personal email address. Please use your work email if you have one. We
            can still accept this address, but confirming your claim may take longer.
          </p>
        }
      </div>
      @if (showError(email())) {
        <p [id]="idPrefix() + '-email-error'" [class]="errorClass" i18n="@@requests.email.invalid">
          Enter a valid email address.
        </p>
      }
    </div>

    <div class="space-y-2">
      <label
        [attr.for]="idPrefix() + '-legal-name'"
        [class]="labelClass"
        i18n="@@requests.claim.legalName.label"
      >
        Company legal name
      </label>
      <input
        [id]="idPrefix() + '-legal-name'"
        type="text"
        autocomplete="organization"
        [formField]="legalName()"
        [attr.aria-invalid]="legalName()().touched() && legalName()().invalid() ? 'true' : null"
        [attr.aria-describedby]="legalNameDescribedBy()"
        [class]="inputClass"
      />
      <p
        [id]="idPrefix() + '-legal-name-hint'"
        class="text-xs text-(--text-secondary)"
        i18n="@@requests.claim.legalName.hint"
      >
        The name used on contracts and invoices. Change it if it is different.
      </p>
      @if (showError(legalName())) {
        <p
          [id]="idPrefix() + '-legal-name-error'"
          [class]="errorClass"
          i18n="@@requests.claim.legalName.error"
        >
          The company's legal name is required.
        </p>
      }
    </div>
  `,
})
export class ClaimantFields {
  /** A field's inline error: the shared recipe (AECI-1984). */
  protected readonly errorClass = FIELD_ERROR_CLASS;
  readonly name = input.required<FieldTree<string>>();
  readonly title = input.required<FieldTree<string>>();
  readonly linkedin = input.required<FieldTree<string>>();
  readonly email = input.required<FieldTree<string>>();
  readonly legalName = input.required<FieldTree<string>>();
  /** Id stem for every control and message. The claim page and drawer use `claim`. */
  readonly idPrefix = input('claim');
  /**
   * AECI-2428: a claim offer's form. The email is the signed-in, offered address, and
   * the offer counts only for it, so the field is read-only and says why.
   */
  readonly emailLocked = input(false);

  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  /** AECI-2443: the offer's locked address reads as locked. The form schema sets
   *  `readonly` (the `[formField]` binding owns the attribute), and this styles it. */
  protected readonly lockedInputClass = `${FIELD_INPUT_CLASS} read-only:bg-(--surface-sunken) read-only:text-(--text-secondary)`;

  /**
   * The address is well formed and at a free mailbox domain (`FREE_EMAIL_DOMAINS`).
   * Shown as soon as that is true, touched or not, so a signed-in visitor whose
   * prefilled address is personal sees it before reaching submit.
   */
  protected readonly personalEmail = computed(() => {
    const field = this.email()();
    return !field.invalid() && isFreeEmailAddress(field.value());
  });

  protected readonly emailDescribedBy = computed(() => {
    const ids: string[] = [];
    if (this.emailLocked()) ids.push(this.idPrefix() + '-email-locked');
    if (this.personalEmail()) ids.push(this.idPrefix() + '-email-personal');
    if (this.showError(this.email())) ids.push(this.idPrefix() + '-email-error');
    return ids.length ? ids.join(' ') : null;
  });

  protected readonly legalNameDescribedBy = computed(() =>
    this.showError(this.legalName())
      ? `${this.idPrefix()}-legal-name-hint ${this.idPrefix()}-legal-name-error`
      : `${this.idPrefix()}-legal-name-hint`,
  );

  protected showError(field: FieldTree<string>): boolean {
    return field().touched() && !!field().getError('standardSchema');
  }
}
