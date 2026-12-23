import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  DOCUMENT,
  type ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  type FieldTree,
  FormField,
  form,
  submit,
  validateStandardSchema,
} from '@angular/forms/signals';

import {
  CLAIM_OWNER_REVIEW_DAYS,
  ClaimFormSchema,
  ListingRequestFormSchema,
  REQUEST_CONFIRMATION_DAYS,
  type FoundVia,
} from '@aeci/shared';

import { AccountApi } from '../../account/account-api';
import { AecButton } from '../button/button';
import { Analytics, type ClaimDialogStep } from '../../analytics/analytics';
import { SessionStatus } from '../../auth/session-status';
import { ClaimRoutedNotice } from '../../requests/claim-routed-notice';
import { ClaimantFields } from '../../requests/claimant-fields';
import { readClaimantPrefill } from '../../requests/claimant-prefill';
import { CompanyCountryField } from '../../requests/company-country-field';
import { RequestsApi } from '../../requests/requests-api';
import { VendorTermsBox, isAcceptedTermsRejection } from '../../requests/vendor-terms-box';
import type { AutocompleteSuggestion } from '../../search/autocomplete-mapping';
import { SearchAutocomplete } from '../../search/search-autocomplete';
import {
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../form-field/form-field-classes';
import { FoundViaField } from '../found-via/found-via-field';

import {
  ClaimDialogService,
  type ClaimDialogOpening,
  type ClaimListing,
} from './claim-dialog.service';
import { AecFormSubmit } from '../form-field/form-submit';
import { AecEarlyInput } from '../form-field/early-input';

/** The three numbered steps, in order. `done` is the receipt, outside the count. The
 *  plan step was removed by AECI-1365. */
const STEPS: readonly ClaimDialogStep[] = ['find', 'you', 'comments'];
/** The counted steps when the flow opens on the typed-in step: Find is a detour. */
const TYPED_START_STEPS: readonly ClaimDialogStep[] = ['you', 'comments'];

/** A step's field: its model key, the control to focus on error, and the field tree. */
type StepField = [keyof ClaimDialogModel, string, FieldTree<string> | FieldTree<boolean>];

/** Every field either path can send. One model, one `form()`. */
interface ClaimDialogModel {
  listing_name: string;
  website: string;
  submitter_name: string;
  submitter_email: string;
  submitter_linkedin_url: string;
  /** AECI-1617: the signer's title. */
  submitter_title: string;
  /** AECI-1617: pre-filled from a found listing's company, editable. Blank on the
   *  typed-in path, whose name may be a product's. */
  company_legal_name: string;
  /** AECI-1705: the company's country (ISO 3166-1 alpha-2), typed-in path only. `''`
   *  until chosen. */
  company_country: string;
  body: string;
  /** AECI-1366: the vendor terms box, on the found path's You step only (AECI-1705). */
  accepted_terms: boolean;
  /** AECI-1063: "How did you find AEC Integrations?" on the comments step of both
   *  paths. `''` = not answered. Never required. */
  found_via: '' | FoundVia;
  found_via_detail: string;
}

/**
 * The claim dialog's steps (AECI-1293, `docs/VENDOR_PROGRAM_PAGE_SPEC.md` §15.2):
 * find it, you, additional comments, done. AECI-1365 removed the plan step.
 * `ClaimDialog` is the BrnDialog shell around it; this component holds the state, so
 * its spec needs no overlay.
 *
 * **Two paths.** A catalog listing (`found`) submits `POST /api/requests/claim` with
 * the comments as the claim's `body`. A typed-in listing
 * (`typed`, "Not listed? Ask us to add it") submits `POST /api/requests/listing`. One model
 * holds both; the active path picks the shared Zod schema that validates it
 * (`ClaimFormSchema` or `ListingRequestFormSchema`), so the LinkedIn host allowlist and
 * every other rule match the API exactly.
 *
 * **Steps.** "Continue" checks only the fields on screen. Back returns one step, and
 * never appears on Find or on the receipt. Focus moves to the step heading on every
 * change, so a screen reader hears where it is.
 *
 * **Embedded, from the typed-in step** (AECI-1474, `VENDOR_PROGRAM_PAGE_SPEC.md`
 * §2.5). The listing request page renders this flow inline with `embedded` set and
 * opens it with `start: 'typed'`. It starts on the typed-in You step, focuses the
 * first field, and fires one `claim_dialog_step` (`you`, `typed`), never `find`.
 * The indicator counts two steps, You "Step 1 of 2" and Comments "Step 2 of 2", on
 * either path. Back still goes to Find, which shows no indicator: there it is a
 * detour. Embedded drops the dialog's scroll classes, so the form flows in the page,
 * and the receipt has no "Done": there is no dialog to close.
 *
 * **Analytics** (§15.7). `claim_dialog_step` once per step shown, with the page, the
 * control that opened it and the path. `claim_requested` or `listing_requested` on a
 * `201`, with `confirmation_required`. Never the search text, a typed name, a website
 * or an email.
 *
 * **The emailed link** (AECI-1435, ADR 0043). Unless the visitor is signed in with the
 * typed address, the API parks the submit and answers `confirmation_required: true`.
 * The receipt then reads "Check your inbox": the claim is not sent until the link in
 * the email is clicked. Otherwise it is today's "sent" receipt.
 *
 * **Vendor terms** (AECI-1366). A found listing's You step carries the required terms box,
 * so Continue stops on it. The typed-in path has no box (AECI-1705): it is a request to
 * be listed, not a claim, and asks for the company's country instead. The dialog's
 * title and description say so (`ClaimDialogService.typed`). A found listing also looks up whether the company
 * already has an owner seat (`RequestsApi.getClaimTarget`) and, if so, shows the routed
 * notice and the routed receipt. The lookup fails quiet and never blocks the submit.
 * The claim carries `routed_notice_shown`, true only when that notice was on screen
 * (AECI-1972, ruling 61): the API routes to the company's owners only then.
 *
 * Signed-in visitors get the email prefill `RequestFormBody` gives them, one-shot and
 * browser-only. Every string is `i18n` / `$localize`. Light only.
 */
@Component({
  selector: 'aec-claim-dialog-flow',
  imports: [
    AecFormSubmit,
    AecButton,
    ClaimantFields,
    ClaimRoutedNotice,
    CompanyCountryField,
    FormField,
    AecEarlyInput,
    FoundViaField,
    SearchAutocomplete,
    VendorTermsBox,
  ],
  host: { '[class]': 'hostClass()' },
  template: `
    @if (showProgress()) {
      <div class="border-b border-(--border-default) px-6 pb-4" data-testid="claim-dialog-progress">
        <p class="text-xs font-semibold text-(--text-secondary)">
          <span i18n="@@claimDialog.progress">Step {{ stepNumber() }} of {{ stepCount() }}</span>
          <span aria-hidden="true"> · </span>
          <span>{{ stepName() }}</span>
        </p>
        <div class="mt-2 h-1 overflow-hidden rounded-full bg-(--surface-sunken)" aria-hidden="true">
          <div
            class="h-full rounded-full bg-(--accent-primary) transition-[width] duration-200 motion-reduce:transition-none"
            [style.width.%]="(stepNumber() / stepCount()) * 100"
          ></div>
        </div>
      </div>
    }

    <div [class]="bodyClass()" data-testid="claim-dialog-body">
      @switch (step()) {
        @case ('find') {
          <h3 #stepHeading tabindex="-1" [class]="headingClass" i18n="@@claimDialog.find.heading">
            Find your listing
          </h3>
          <p class="mt-1 text-sm text-(--text-secondary)" i18n="@@claimDialog.find.lede">
            Your product or company may already be listed, under a different name.
          </p>
          <div class="mt-6">
            <aec-search-autocomplete
              inputId="claim-dialog-search"
              [label]="searchLabel"
              [labelVisible]="true"
              [placeholder]="searchPlaceholder"
              [searchName]="searchName"
              inputClass="w-full"
              inputHeightClass="h-11"
              (suggestionChosen)="choose($event)"
            />
          </div>
          <p class="mt-4 text-sm text-(--text-secondary)">
            <span i18n="@@claimDialog.find.notListedLead">Not listed?</span>
            {{ ' ' }}
            <button
              type="button"
              (click)="typeItIn()"
              [class]="textButtonClass"
              data-testid="claim-dialog-type-it-in"
              i18n="@@claimDialog.find.askToAdd"
            >
              Ask us to add it
            </button>
          </p>
        }
        @case ('done') {
          <span
            aria-hidden="true"
            class="inline-flex size-9 items-center justify-center rounded-full bg-(--accent-primary-soft) text-(--accent-primary)"
          >
            @if (confirmationRequired()) {
              <svg
                class="size-[18px]"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <path d="m3 7 9 6 9-6" />
              </svg>
            } @else {
              <svg
                class="size-[18px]"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M20 6 9 17l-5-5" />
              </svg>
            }
          </span>
          @if (confirmationRequired()) {
            <!-- AECI-1435: nothing is sent until the emailed link is clicked. Focus
                 moves to the heading, as on every step, so it is announced. -->
            <div data-testid="claim-dialog-check-inbox">
              <h3
                #stepHeading
                tabindex="-1"
                [class]="headingClass + ' mt-3'"
                i18n="@@claimDialog.done.confirm.heading"
              >
                Check your inbox
              </h3>
              @if (path() === 'typed') {
                <p
                  class="mt-2 text-sm leading-relaxed text-(--text-secondary)"
                  i18n="@@claimDialog.done.confirm.typed.body"
                >
                  We've sent a link to
                  <strong class="font-semibold break-all text-(--text-primary)">{{
                    sentTo()
                  }}</strong
                  >. Your request is not sent until you click it.
                </p>
              } @else {
                <p
                  class="mt-2 text-sm leading-relaxed text-(--text-secondary)"
                  i18n="@@claimDialog.done.confirm.body"
                >
                  We've sent a link to
                  <strong class="font-semibold break-all text-(--text-primary)">{{
                    sentTo()
                  }}</strong
                  >. Your claim is not sent until you click it.
                </p>
              }
              <p
                class="mt-3 text-sm leading-relaxed text-(--text-secondary)"
                i18n="@@claimDialog.done.confirm.expiry"
              >
                The link works for {{ confirmDays }} days. If it does not arrive, check your spam
                folder, or start again with the same email.
              </p>
            </div>
          } @else if (path() === 'typed') {
            <h3
              #stepHeading
              tabindex="-1"
              [class]="headingClass + ' mt-3'"
              i18n="@@claimDialog.done.typed.heading"
            >
              Request sent
            </h3>
            <p
              class="mt-2 text-sm leading-relaxed text-(--text-secondary)"
              i18n="@@claimDialog.done.typed.body"
            >
              We've emailed a receipt to
              <strong class="font-semibold break-all text-(--text-primary)">{{ sentTo() }}</strong
              >. We'll check that you work for the company. We may add
              <strong class="font-semibold text-(--text-primary)">{{ sentName() }}</strong> to the
              directory if it meets our
              <a
                href="/docs/trust/listing-submissions"
                target="_blank"
                rel="noopener"
                class="font-semibold text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)"
                >listing conditions<span class="sr-only"> (opens in a new tab)</span></a
              >. If we add it, we'll write to you there so you can finish your claim.
            </p>
          } @else {
            <h3
              #stepHeading
              tabindex="-1"
              [class]="headingClass + ' mt-3'"
              i18n="@@requests.sent.claim.title"
            >
              Claim sent
            </h3>
            @if (sentAsRouted()) {
              <p
                class="mt-2 text-sm leading-relaxed text-(--text-secondary)"
                i18n="@@requests.sent.claim.subtitle.routed"
              >
                We've emailed a receipt to
                <strong class="font-bold break-all text-(--text-primary)">{{ sentTo() }}</strong
                >.
              </p>
            } @else {
              <p
                class="mt-2 text-sm leading-relaxed text-(--text-secondary)"
                i18n="@@requests.sent.claim.subtitle"
              >
                We've emailed a receipt to
                <strong class="font-bold break-all text-(--text-primary)">{{ sentTo() }}</strong
                >. We'll write to you there with our decision.
              </p>
            }
            <div
              class="mt-6 rounded-panel border border-(--border-default) bg-(--surface-raised) p-4"
            >
              <p
                class="text-sm font-bold text-(--text-primary)"
                i18n="@@requests.sent.next.heading"
              >
                What happens next
              </p>
              <ol
                class="mt-2 list-decimal space-y-1 ps-6 text-sm leading-relaxed text-(--text-secondary)"
              >
                @if (sentAsRouted()) {
                  <!-- AECI-1366: the company's team decides first (AECI-1368). -->
                  <li data-testid="claim-dialog-sent-routed">
                    @if (routedCompany(); as name) {
                      <ng-container i18n="@@requests.sent.claim.routed"
                        >The team at {{ name }} has been asked to confirm you.</ng-container
                      >
                    } @else {
                      <ng-container i18n="@@requests.sent.claim.routed.unnamed"
                        >The team at this company has been asked to confirm you.</ng-container
                      >
                    }
                  </li>
                  <li i18n="@@requests.sent.claim.routed.accept">
                    If they accept, you get an invitation email to join.
                  </li>
                  <li i18n="@@requests.sent.claim.routed.fallback">
                    If nobody answers within {{ reviewDays }} days, we review your claim and write
                    to you.
                  </li>
                } @else {
                  <li i18n="@@requests.sent.claim.step1">
                    A person at AEC Integrations reviews every claim. Nothing is granted
                    automatically.
                  </li>
                  <li i18n="@@requests.sent.claim.step2">
                    We check your email domain against your company's website, and your LinkedIn if
                    you added it.
                  </li>
                  <li i18n="@@requests.sent.claim.step3">
                    If we approve it, we email you a link to your vendor portal.
                  </li>
                }
              </ol>
            </div>
          }
        }
        @default {
          <form method="dialog" id="claim-dialog-form" novalidate (aecSubmit)="primary()">
            @switch (step()) {
              @case ('you') {
                <h3
                  #stepHeading
                  tabindex="-1"
                  [class]="headingClass"
                  i18n="@@claimDialog.you.heading"
                >
                  About you
                </h3>
                @if (path() === 'found') {
                  <p
                    class="mt-3 flex flex-wrap items-baseline gap-x-2 rounded-panel bg-(--surface-raised) px-3 py-2 text-sm text-(--text-primary)"
                    data-testid="claim-dialog-listing"
                  >
                    <!-- AECI-1364: the claim is on the company. A product hit names
                         the company and the product page it came from. -->
                    @if (listing(); as l) {
                      @if (l.company && l.product) {
                        <span class="text-(--text-secondary)" i18n="@@claimDialog.you.claimingFrom"
                          >Claiming
                          <strong class="font-semibold text-(--text-primary)">{{
                            l.company
                          }}</strong>
                          from the
                          <strong class="font-semibold text-(--text-primary)">{{
                            l.product
                          }}</strong>
                          page</span
                        >
                      } @else {
                        <span class="text-(--text-secondary)" i18n="@@claimDialog.you.claiming"
                          >Claiming</span
                        >
                        <strong class="font-semibold">{{ l.company ?? l.name }}</strong>
                      }
                    }
                    <button
                      type="button"
                      (click)="toFind()"
                      [class]="textButtonClass"
                      i18n="@@claimDialog.you.change"
                    >
                      Change
                    </button>
                  </p>
                  <aec-claim-routed-notice
                    class="mt-3"
                    [show]="routed()"
                    [company]="routedCompany()"
                  />
                } @else {
                  <p class="mt-1 text-sm text-(--text-secondary)">
                    <span i18n="@@claimDialog.you.typedLede"
                      >Tell us the product or company to add.</span
                    >
                  </p>
                  <div class="mt-6 space-y-6">
                    <div class="space-y-2">
                      <label
                        for="claim-dialog-listing-name"
                        [class]="labelClass"
                        i18n="@@claimDialog.you.listingName"
                      >
                        Product or company name
                      </label>
                      <input
                        id="claim-dialog-listing-name"
                        type="text"
                        autocomplete="organization"
                        [formField]="form.listing_name"
                        [attr.aria-invalid]="invalid(form.listing_name) ? 'true' : null"
                        [attr.aria-describedby]="
                          invalid(form.listing_name) ? 'claim-dialog-listing-name-error' : null
                        "
                        [class]="inputClass"
                      />
                      @if (invalid(form.listing_name)) {
                        <p
                          id="claim-dialog-listing-name-error"
                          [class]="errorClass"
                          i18n="@@claimDialog.you.listingName.error"
                        >
                          Enter the product or company name.
                        </p>
                      }
                    </div>
                    <div class="space-y-2">
                      <label
                        for="claim-dialog-website"
                        [class]="labelClass"
                        i18n="@@claimDialog.you.website"
                      >
                        Website
                      </label>
                      <input
                        id="claim-dialog-website"
                        type="url"
                        inputmode="url"
                        autocomplete="url"
                        placeholder="https://"
                        [formField]="form.website"
                        [attr.aria-invalid]="invalid(form.website) ? 'true' : null"
                        [attr.aria-describedby]="
                          invalid(form.website) ? 'claim-dialog-website-error' : null
                        "
                        [class]="inputClass"
                      />
                      @if (invalid(form.website)) {
                        <p
                          id="claim-dialog-website-error"
                          [class]="errorClass"
                          i18n="@@claimDialog.you.website.error"
                        >
                          Enter the website, starting with https://
                        </p>
                      }
                    </div>
                  </div>
                }
                <aec-claimant-fields
                  class="mt-6"
                  idPrefix="claim-dialog"
                  [name]="form.submitter_name"
                  [title]="form.submitter_title"
                  [linkedin]="form.submitter_linkedin_url"
                  [email]="form.submitter_email"
                  [legalName]="form.company_legal_name"
                />
                @if (path() === 'typed') {
                  <!-- AECI-1705: a request to be listed, not a claim. No vendor terms box;
                       the company's country helps us check the company is real. -->
                  <aec-company-country-field
                    class="mt-6"
                    idPrefix="claim-dialog-country"
                    [field]="form.company_country"
                  />
                } @else {
                  <aec-vendor-terms-box
                    class="mt-6"
                    idPrefix="claim-dialog"
                    [field]="form.accepted_terms"
                    [rejected]="termsRejected()"
                  />
                }
              }
              @case ('comments') {
                <h3
                  #stepHeading
                  tabindex="-1"
                  [class]="headingClass"
                  i18n="@@claimDialog.comments.heading"
                >
                  Anything to add?
                </h3>
                <div class="mt-4 space-y-2">
                  <label
                    for="claim-dialog-comments"
                    [class]="labelClass"
                    i18n="@@requests.claim.comments.label"
                  >
                    Additional comments
                    <span class="font-normal normal-case text-(--text-tertiary)">(optional)</span>
                  </label>
                  <textarea
                    id="claim-dialog-comments"
                    rows="5"
                    [formField]="form.body"
                    [attr.aria-invalid]="invalid(form.body) ? 'true' : null"
                    [attr.aria-describedby]="
                      invalid(form.body)
                        ? 'claim-dialog-comments-hint claim-dialog-comments-error'
                        : 'claim-dialog-comments-hint'
                    "
                    [class]="inputClass"
                  ></textarea>
                  <p
                    id="claim-dialog-comments-hint"
                    class="text-xs text-(--text-secondary)"
                    i18n="@@claimDialog.comments.hint"
                  >
                    Your team, the products you make, or anything that helps us review your claim.
                    Up to 2,000 characters.
                  </p>
                  @if (invalid(form.body)) {
                    <p
                      id="claim-dialog-comments-error"
                      [class]="errorClass"
                      i18n="@@requests.claim.body.error"
                    >
                      Keep this under 2,000 characters.
                    </p>
                  }
                </div>
                <!-- AECI-1063: the optional "How did you find us?" question. -->
                <aec-found-via-field
                  class="mt-6"
                  idPrefix="claim-dialog-found-via"
                  [value]="form.found_via().value()"
                  (valueChange)="form.found_via().value.set($event)"
                  [detail]="form.found_via_detail().value()"
                  (detailChange)="form.found_via_detail().value.set($event)"
                />
                @if (submitError() === 'gone') {
                  <p class="mt-4 text-sm font-semibold text-(--text-primary)" role="alert">
                    <span i18n="@@claimDialog.error.gone"
                      >That listing is no longer available.</span
                    >
                    {{ ' ' }}
                    <button
                      type="button"
                      (click)="typeItInFromGone()"
                      [class]="textButtonClass"
                      i18n="@@claimDialog.error.askInstead"
                    >
                      Ask us to add it instead
                    </button>
                  </p>
                } @else if (submitError() === 'failed') {
                  <p
                    class="mt-4 text-sm font-semibold text-(--text-primary)"
                    role="alert"
                    i18n="@@requests.submitFailed"
                  >
                    Something went wrong. Please try again.
                  </p>
                }
              }
            }
          </form>
        }
      }
    </div>

    @if (step() !== 'find' && !(step() === 'done' && embedded())) {
      <div
        class="flex flex-wrap items-center justify-end gap-3 border-t border-(--border-default) px-6 py-4"
        data-testid="claim-dialog-footer"
      >
        @if (step() === 'done') {
          <button aecButton type="button" (click)="done.emit()" i18n="@@requests.sent.done">
            Done
          </button>
        } @else {
          @if (canGoBack()) {
            <button
              aecButton
              variant="secondary"
              type="button"
              (click)="back()"
              [class]="'me-auto'"
              data-testid="claim-dialog-back"
              i18n="@@claimDialog.back"
            >
              Back
            </button>
          }
          <button
            aecButton
            type="submit"
            form="claim-dialog-form"
            [disabled]="primaryDisabled()"
            data-testid="claim-dialog-primary"
          >
            @if (step() !== 'comments') {
              <span i18n="@@claimDialog.continue">Continue</span>
            } @else if (submitting()) {
              <span i18n="@@requests.submitting">Submitting…</span>
            } @else if (path() === 'typed') {
              <span i18n="@@claimDialog.submit.typed">Send request</span>
            } @else {
              <span i18n="@@requests.claim.submit">Send claim</span>
            }
          </button>
        }
      </div>
    }
  `,
})
export class ClaimDialogFlow implements OnInit {
  /** A field's inline error: the shared recipe (AECI-1984). */
  protected readonly errorClass = FIELD_ERROR_CLASS;
  private readonly api = inject(RequestsApi);
  private readonly analytics = inject(Analytics);
  private readonly session = inject(SessionStatus);
  private readonly account = inject(AccountApi);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly dialog = inject(ClaimDialogService);

  /** How the dialog was opened. Read in `ngOnInit`, and by the step count. */
  readonly opening = input.required<ClaimDialogOpening>();
  /**
   * Rendered inline in a page, not in the dialog (AECI-1474): no inner scroll and no
   * "Done" on the receipt.
   */
  readonly embedded = input(false);
  /** "Done" on the receipt. The shell closes the dialog. */
  readonly done = output<void>();

  /**
   * The steps the indicator counts. Opened on the typed-in step (AECI-1474), Find is a
   * detour, not step 1: You is "Step 1 of 2", Comments "Step 2 of 2", and Find shows
   * no progress at all. The dialog counts all three.
   */
  private readonly countedSteps = computed<readonly ClaimDialogStep[]>(() =>
    this.opening().start === 'typed' ? TYPED_START_STEPS : STEPS,
  );
  protected readonly stepCount = computed(() => this.countedSteps().length);
  protected readonly step = signal<ClaimDialogStep>('find');
  protected readonly path = signal<'found' | 'typed' | null>(null);
  protected readonly listing = signal<ClaimListing | null>(null);
  protected readonly submitting = signal(false);
  protected readonly submitError = signal<'gone' | 'failed' | null>(null);
  protected readonly sentTo = signal('');
  protected readonly sentName = signal('');

  /** AECI-1366: the chosen company has an owner seat, so its team confirms first. */
  protected readonly routed = signal(false);
  /**
   * AECI-1972 (ruling 61): the routed notice was on screen for the chosen listing. The
   * notice sits on the You step, so a lookup that lands after the visitor moved on to
   * Comments does not count until they come back to it. Sent as `routed_notice_shown`.
   * The API routes the claim to the company's owners only when it is true.
   */
  private readonly noticeShown = signal(false);
  /** AECI-1972: the claim was sent with `routed_notice_shown: true`. Drives the routed
   *  receipt, so the receipt matches what the API was told, not the live lookup. */
  protected readonly sentAsRouted = signal(false);
  /** AECI-1366: the server refused the submit on `accepted_terms` (a stale bundle). */
  protected readonly termsRejected = signal(false);
  protected readonly reviewDays = CLAIM_OWNER_REVIEW_DAYS;
  /** AECI-1435: the API parked the submit until the emailed link is clicked, so the
   *  receipt says "Check your inbox" instead of "sent". */
  protected readonly confirmationRequired = signal(false);
  protected readonly confirmDays = REQUEST_CONFIRMATION_DAYS;
  /** The company named by the routed notice and receipt. */
  protected readonly routedCompany = computed(() => {
    const l = this.listing();
    return l ? (l.company ?? l.name) : null;
  });

  private readonly stepHeading = viewChild<ElementRef<HTMLElement>>('stepHeading');

  /** The last legal name `seedLegalName` wrote, to tell it from one the visitor typed. */
  private seededLegalName = '';

  /** AECI-1617: Continue on a found listing's You step stays off until the box is
   *  ticked, like the submit on the routed page and the drawer. The typed-in path has no
   *  box (AECI-1705). */
  protected readonly primaryDisabled = computed(
    () =>
      this.submitting() ||
      (this.step() === 'you' && this.path() === 'found' && !this.model().accepted_terms),
  );

  private readonly model = signal<ClaimDialogModel>({
    listing_name: '',
    website: '',
    submitter_name: '',
    submitter_email: '',
    submitter_linkedin_url: '',
    submitter_title: '',
    company_legal_name: '',
    company_country: '',
    body: '',
    accepted_terms: false,
    found_via: '',
    found_via_detail: '',
  });

  /** Validated against the shared schema of the active path: the API's own rules. */
  protected readonly form = form(this.model, (p) => {
    validateStandardSchema(p, () =>
      this.path() === 'typed' ? ListingRequestFormSchema : ClaimFormSchema,
    );
  });

  protected readonly stepNumber = computed(() =>
    Math.max(1, this.countedSteps().indexOf(this.step()) + 1),
  );
  /** Only on a counted step: never on the receipt, nor on Find after a typed start. */
  protected readonly showProgress = computed(() => this.countedSteps().includes(this.step()));
  protected readonly stepName = computed(() => {
    switch (this.step()) {
      case 'find':
        return $localize`:@@claimDialog.stepName.find:Find it`;
      case 'you':
        return $localize`:@@claimDialog.stepName.you:You`;
      default:
        return $localize`:@@claimDialog.stepName.comments:Comments`;
    }
  });
  protected readonly canGoBack = computed(() => this.step() !== 'done' && this.step() !== 'find');
  /** The dialog fills its panel and scrolls inside it. Embedded, the page scrolls. */
  protected readonly hostClass = computed(() =>
    this.embedded() ? 'flex flex-col' : 'flex min-h-0 flex-1 flex-col',
  );
  protected readonly bodyClass = computed(() =>
    this.embedded() ? 'px-6 py-6' : 'min-h-0 flex-1 overflow-y-auto px-6 py-6',
  );

  /** The finder's search landmark, distinct from the header's "Site search" (AECI-830). */
  protected readonly searchName = $localize`:@@claimDialog.find.landmark:Find your listing`;
  protected readonly searchLabel = $localize`:@@vendorProgram.find.label:Your product or company`;
  protected readonly searchPlaceholder = $localize`:@@vendorProgram.find.placeholder:Search for your product or company`;

  protected readonly headingClass = 'font-display text-(--text-primary) focus:outline-none';
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly textButtonClass =
    'font-semibold text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';

  private prefilledEmail = false;
  private prefilledAccount = false;

  constructor() {
    // The signed-in prefill `RequestFormBody` does: one-shot, never over the visitor.
    effect(() => {
      const email = this.session.email();
      if (!email) return;
      untracked(() => {
        if (this.prefilledEmail || this.model().submitter_email) return;
        this.prefilledEmail = true;
        this.model.update((m) => ({ ...m, submitter_email: email }));
      });
    });
    // AECI-2443: name and LinkedIn from the account, as `RequestFormBody` does.
    effect(() => {
      if (!this.session.email()) return;
      untracked(() => {
        if (this.prefilledAccount) return;
        this.prefilledAccount = true;
        void this.prefillFromAccount();
      });
    });
  }

  /** Fills name and LinkedIn while each is empty. A failed read leaves the form alone. */
  private async prefillFromAccount(): Promise<void> {
    const prefill = await readClaimantPrefill(this.account);
    if (!prefill) return;
    this.model.update((m) => ({
      ...m,
      submitter_name:
        m.submitter_name.trim() === '' && prefill.name ? prefill.name : m.submitter_name,
      submitter_linkedin_url:
        m.submitter_linkedin_url.trim() === '' && prefill.linkedin
          ? prefill.linkedin
          : m.submitter_linkedin_url,
    }));
  }

  ngOnInit(): void {
    if (this.opening().start === 'typed') {
      // AECI-1474: the listing request page opens on the typed-in You step, with
      // focus in its first field rather than on the step heading. No scroll, so the
      // page's heading and explainer stay in view. Below `lg` they stack above the
      // form, so the focused field can start below the fold (§2.5, ruling 2026-10-24).
      this.path.set('typed');
      this.show('you', false);
      // AECI-1720: the page is server-rendered, so the visitor may already be typing in
      // the form when the app takes over. Focus stays where they put it: moving it would
      // send their next keys to the first field.
      afterNextRender(
        () => {
          const form = this.document.getElementById('claim-dialog-form');
          if (form?.contains(this.document.activeElement)) return;
          this.document.getElementById('claim-dialog-listing-name')?.focus({ preventScroll: true });
        },
        { injector: this.injector },
      );
      return;
    }
    // A page that already knows the company (`/vendor-program?vendor=`) skips Find it.
    // "Change" still goes back to it. Focus goes to the You heading, so the step is
    // announced instead of a search box the visitor never saw.
    const seed = this.dialog.seed();
    if (seed) {
      this.select(seed);
    } else {
      this.show('find', false);
    }
  }

  /**
   * AECI-1617: the legal name follows the chosen listing until the visitor edits it. A
   * value they typed is never replaced. Clearing the seed leaves the typed-in path blank.
   */
  private seedLegalName(name: string): void {
    const current = this.model().company_legal_name;
    if (current && current !== this.seededLegalName) return;
    this.seededLegalName = name;
    this.model.update((m) => ({ ...m, company_legal_name: name }));
  }

  /** A suggestion chosen in step 1: that listing, then step 2. */
  protected choose(hit: AutocompleteSuggestion): void {
    const slug = hit.routerLink.at(-1);
    if (!slug) return;
    // AECI-1364: a claim is on the company. A vendor hit IS the company. A product
    // hit names its vendor in `subtitle` (the record's `vendor_name`); the API
    // resolves that vendor's id from the product slug, so no vendor slug is needed.
    this.select(
      hit.kind === 'vendor'
        ? { targetType: 'vendor', slug, name: hit.title, company: hit.title, product: null }
        : {
            targetType: 'product',
            slug,
            name: hit.title,
            company: hit.subtitle,
            product: hit.title,
          },
    );
  }

  /** A found listing, chosen in step 1 or seeded by the page: step 2. */
  private select(listing: ClaimListing): void {
    this.listing.set(listing);
    this.seedLegalName(listing.company ?? '');
    this.path.set('found');
    this.submitError.set(null);
    this.routed.set(false);
    this.noticeShown.set(false);
    void this.loadClaimTarget(listing);
    this.show('you');
  }

  /**
   * AECI-1366: whether the chosen company already has an owner seat. Fails quiet: an
   * error leaves the notice off and the submit open. A reply for a listing the visitor
   * has since changed is dropped.
   */
  private async loadClaimTarget(listing: ClaimListing): Promise<void> {
    try {
      const target = await this.api.getClaimTarget({
        targetType: listing.targetType,
        slug: listing.slug,
      });
      if (this.listing() !== listing) return;
      this.routed.set(target.has_seats);
      this.markNoticeShown();
    } catch {
      // No disclosure. Never block the submit. The claim goes to AECi, not the owners.
    }
  }

  /** AECI-1972: record that the routed notice is on screen. It renders on the You step
   *  of a found listing whenever `routed()` is true. */
  private markNoticeShown(): void {
    if (this.step() === 'you' && this.path() === 'found' && this.routed()) {
      this.noticeShown.set(true);
    }
  }

  protected typeItIn(): void {
    this.path.set('typed');
    this.submitError.set(null);
    this.routed.set(false);
    this.noticeShown.set(false);
    this.seedLegalName('');
    this.show('you');
  }

  /** A found listing 404'd on submit: carry its name into the typed-in path. */
  protected typeItInFromGone(): void {
    const name = this.listing()?.name ?? '';
    this.model.update((m) => ({ ...m, listing_name: m.listing_name || name }));
    this.listing.set(null);
    this.typeItIn();
  }

  protected toFind(): void {
    this.show('find');
  }

  protected back(): void {
    const index = STEPS.indexOf(this.step());
    if (index > 0) this.show(STEPS[index - 1]!);
  }

  /** Continue, or send on the last step. */
  protected async primary(): Promise<void> {
    switch (this.step()) {
      case 'you':
        if (this.checkFields(this.youFields())) this.show('comments');
        return;
      case 'comments':
        if (this.checkFields([['body', 'claim-dialog-comments', this.form.body]]))
          await this.send();
        return;
      default:
        return;
    }
  }

  protected invalid(field: FieldTree<string>): boolean {
    return field().touched() && !!field().getError('standardSchema');
  }

  /** Step 2's fields: the model key, the control to focus on error, and the field. */
  private youFields(): StepField[] {
    const fields: StepField[] = [];
    if (this.path() === 'typed') {
      fields.push(['listing_name', 'claim-dialog-listing-name', this.form.listing_name]);
      fields.push(['website', 'claim-dialog-website', this.form.website]);
    }
    fields.push(
      ['submitter_name', 'claim-dialog-name', this.form.submitter_name],
      ['submitter_title', 'claim-dialog-title', this.form.submitter_title],
      ['submitter_linkedin_url', 'claim-dialog-linkedin', this.form.submitter_linkedin_url],
      ['submitter_email', 'claim-dialog-email', this.form.submitter_email],
      ['company_legal_name', 'claim-dialog-legal-name', this.form.company_legal_name],
    );
    // AECI-1705: the typed-in path asks for the country, and only a claim has the box.
    if (this.path() === 'typed') {
      fields.push(['company_country', 'claim-dialog-country-trigger', this.form.company_country]);
    } else {
      fields.push(['accepted_terms', 'claim-dialog-terms', this.form.accepted_terms]);
    }
    return fields;
  }

  /**
   * Touch the step's fields, so their messages show, and check them against the active
   * shared schema synchronously: the form's own schema validation may still be pending
   * when Continue is pressed. On any error, focus the first bad control and stay.
   *
   * AECI-1859: the field errors are not `role="alert"`, because a screen reader speaks
   * only the last of several that appear at once. Focus moves after the render, once
   * the control's `aria-describedby` names its error, so the focus reads it.
   */
  private checkFields(fields: StepField[]): boolean {
    for (const [, , field] of fields) field().markAsTouched();
    const schema = this.path() === 'typed' ? ListingRequestFormSchema : ClaimFormSchema;
    const result = schema.safeParse(this.model());
    const badKeys = new Set(
      result.success ? [] : result.error.issues.map((i) => String(i.path[0])),
    );
    const bad = fields.find(([key]) => badKeys.has(key));
    if (!bad) return true;
    afterNextRender(() => this.document.getElementById(bad[1])?.focus(), {
      injector: this.injector,
    });
    return false;
  }

  private async send(): Promise<void> {
    this.submitError.set(null);
    this.termsRejected.set(false);
    this.submitting.set(true);
    await submit(this.form, async (f) => {
      const v = f().value();
      const opening = this.opening();
      const identity = {
        submitter_name: v.submitter_name,
        submitter_email: v.submitter_email,
        submitter_linkedin_url: v.submitter_linkedin_url,
        submitter_title: v.submitter_title,
        company_legal_name: v.company_legal_name,
        body: v.body,
        found_via: v.found_via,
        found_via_detail: v.found_via_detail.trim(),
      };
      const foundVia = v.found_via || null;
      const listing = this.listing();
      try {
        if (this.path() === 'found' && listing) {
          // The schema already refused an unchecked box; this narrows the type.
          if (!v.accepted_terms) return undefined;
          // AECI-1972: read once, before the request, so the receipt matches it.
          const noticeShown = this.noticeShown();
          const res = await this.api.submitClaim(
            { targetType: listing.targetType, slug: listing.slug },
            { ...identity, accepted_terms: true, routed_notice_shown: noticeShown },
          );
          this.sentAsRouted.set(noticeShown);
          this.confirmationRequired.set(res.confirmation_required);
          this.analytics.claimRequested({
            target_type: listing.targetType,
            slug: listing.slug,
            request_id: res.request_id,
            confirmation_required: res.confirmation_required,
            found_via: foundVia,
          });
        } else {
          // AECI-1705: no `accepted_terms`. A listing request accepts no terms.
          const res = await this.api.submitListing({
            ...identity,
            listing_name: v.listing_name,
            website: v.website,
            company_country: v.company_country,
          });
          this.confirmationRequired.set(res.confirmation_required);
          this.analytics.listingRequested({
            page: opening.page,
            confirmation_required: res.confirmation_required,
            found_via: foundVia,
          });
        }
        this.sentTo.set(v.submitter_email.trim());
        this.sentName.set(v.listing_name.trim());
        this.show('done');
      } catch (err) {
        if (this.path() === 'found' && isAcceptedTermsRejection(err)) {
          // AECI-1366: back to the You step, with the box's own error and focus on it.
          this.termsRejected.set(true);
          this.model.update((m) => ({ ...m, accepted_terms: false }));
          this.show('you', false);
          afterNextRender(() => this.document.getElementById('claim-dialog-terms')?.focus(), {
            injector: this.injector,
          });
          return undefined;
        }
        this.submitError.set(
          err instanceof HttpErrorResponse && err.status === 404 && this.path() === 'found'
            ? 'gone'
            : 'failed',
        );
      }
      return undefined;
    });
    this.submitting.set(false);
  }

  /** Show a step, report it, and move focus to its heading. */
  private show(step: ClaimDialogStep, focus = true): void {
    this.step.set(step);
    this.markNoticeShown();
    const opening = this.opening();
    const path = this.path();
    // AECI-1364: "Claim <Company>" once a found listing names it. The Find step reads
    // "Claim your company". AECI-1705: the typed-in path reads "Ask us to list your
    // product", because it is a request to be listed, not a claim.
    this.dialog.setCompany(
      step !== 'find' && path === 'found' ? (this.listing()?.company ?? null) : null,
    );
    this.dialog.setTyped(step !== 'find' && path === 'typed');
    this.analytics.claimDialogStep({
      step,
      page: opening.page,
      entry: opening.entry,
      ...(step !== 'find' && path ? { path } : {}),
    });
    if (!focus) return;
    afterNextRender(
      () => {
        if (step === 'find') {
          this.document.getElementById('claim-dialog-search')?.focus();
        } else {
          this.stepHeading()?.nativeElement.focus();
        }
      },
      { injector: this.injector },
    );
  }
}
