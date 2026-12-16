import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import { OverlayModule } from '@angular/cdk/overlay';
import { FormField, form, submit, validateStandardSchema } from '@angular/forms/signals';
import { Meta, Title } from '@angular/platform-browser';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
} from '@spartan-ng/brain/dialog';

import {
  ApiErrorCode,
  SubmitReviewSchema,
  type AccountReview,
  type ProductDetail,
  type SubmitReviewInput,
  type SubmitReviewResponse,
} from '@aeci/shared';

import { AccountApi } from '../account/account-api';
import { Analytics } from '../analytics/analytics';
import { AuthService } from '../auth/auth.service';
import { NotFound } from '../not-found/not-found';
import { LogoOrInitial } from '../shared/logo-or-initial/logo-or-initial';
import { NewTabIcon } from '../shared/new-tab-icon/new-tab-icon';

import { ReviewsApi } from './reviews-api';
import { AecButton } from '../shared/button/button';
import { AecCard } from '../shared/card/card';
import { AecIcon } from '../shared/icon/icon';
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
  FORM_FOOTER_CLASS,
} from '../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../shared/form-field/form-submit';
import { AecEarlyInput } from '../shared/form-field/early-input';

/**
 * One "would you recommend" segment (AECI-1807): the segmented control recipe of the
 * Cards/Table toggle (DESIGN.md "Inputs / Fields"), 36px segments in a 44px frame.
 */
const SEGMENT_CLASS =
  'inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-mark px-3.5 text-t-14 font-semibold transition-colors duration-fast ease-standard focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';

type RoleValue = NonNullable<SubmitReviewInput['role_at_company']>;
type RecommendValue = NonNullable<SubmitReviewInput['would_recommend']>;

/** A discrete option for the Aria listbox / combobox controls. */
interface Choice<V> {
  readonly value: V;
  readonly label: string;
}

/**
 * The Signal Forms model holds only the REQUIRED review fields. The two ratings
 * seed `0` — an out-of-range value (schema min is 1) that keeps the form invalid
 * (submit disabled) until a star is picked. The optional fields (role, years,
 * recommend) are NOT in this model: Signal Forms doesn't materialise a field
 * node for a property seeded `undefined`, and seeding a sentinel can't be told
 * apart from a real choice — so they're held as standalone signals and merged
 * into the payload at submit (see `buildInput`). Server-set columns
 * (`reviewer_id`, `status`, `locale`) are absent by design
 * (`packages/shared/src/api/reviews.ts`).
 */
interface ReviewModel {
  product_id: string;
  rating_overall: number;
  rating_onboarding: number;
  title: string;
  body: string;
}

/**
 * AECI-200 — the authenticated review-submission form at
 * `/products/:slug/review` (Phase 5.9). The dual-review model: an overall
 * rating + an onboarding rating, a title/body, and optional role-at-company,
 * years-using, and would-recommend. The route is gated SSR-side
 * (`server-runtime.ts` redirects unauthenticated visitors to `/auth/login`);
 * the API (`POST /api/reviews`, AECI-197) is the real enforcement point.
 *
 * This is also the app's **first Angular Aria form** (ADR 0010 / satisfies
 * AECI-133). `@angular/aria@22` GA ships no `radio` and no `select` primitive,
 * so — as recorded on AECI-200 — the discrete-choice controls are built on the
 * primitives that DID ship:
 *   - star ratings (overall + onboarding) and would-recommend → single-select
 *     horizontal `ngListbox` (`role=listbox`/`option`), roving tabindex +
 *     arrow-key keyboard, axe-clean;
 *   - role-at-company → non-editable `ngCombobox` + `ngListbox` popup, mirroring
 *     `search/search-autocomplete.ts` (the first Aria combobox adoption).
 *
 * Bridging: Aria `Listbox`/`Combobox` expose `value` as a `ModelSignal<V[]>`
 * (always an array, even single-select). The two required ratings are bridged
 * into the Signal Form: a local `signal<number[]>` two-way-bound via `[(value)]`
 * (drives the `aria-selected` highlight + roving state) plus a `(valueChange)`
 * handler that writes `values[0]` into the form field and marks it touched. The
 * native `title`/`body` fields bind with `[formField]` directly, exactly like
 * `requests/request-form`. The optional controls just read their own signals.
 *
 * Validation is the shared `SubmitReviewSchema` via `validateStandardSchema`
 * (ADR 0009) — the single source of truth (client + server). The Zod messages
 * are never rendered; the template owns user-facing copy via `$localize`, keyed
 * off field validity (Zod = logic, `$localize` = presentation).
 */
@Component({
  selector: 'aec-review-form',
  imports: [
    AecFormSubmit,
    AecButton,
    AecCard,
    AecIcon,
    FormField,
    AecEarlyInput,
    Listbox,
    Option,
    Combobox,
    ComboboxPopup,
    ComboboxWidget,
    OverlayModule,
    RouterLink,
    NotFound,
    LogoOrInitial,
    NewTabIcon,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
  ],
  templateUrl: './review-form.html',
})
export class ReviewForm {
  private readonly route = inject(ActivatedRoute);
  private readonly api = inject(ReviewsApi);
  private readonly account = inject(AccountApi);
  private readonly auth = inject(AuthService);
  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);
  private readonly analytics = inject(Analytics);
  private readonly injector = inject(Injector);

  /** The resolved product (or `null` → render the shared 404 shell). The
   *  resolver ran before this component, so the snapshot is populated. */
  protected readonly product = this.route.snapshot.data['product'] as ProductDetail | null;

  protected readonly backRouterLink = computed(() => ['/products', this.product?.slug ?? '']);

  // The shared field recipe (`shared/form-field/form-field-classes.ts`), as the claim
  // dialog, `/welcome` and `/account` use it (AECI-1807).
  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  /** The years field keeps its short width. */
  protected readonly yearsInputClass = FIELD_INPUT_CLASS.replace('w-full', 'w-28');
  protected readonly hintClass = FIELD_HINT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly footerClass = FORM_FOOTER_CLASS;
  /** A standalone link: the in-text link look with a 44px target (AECI-1808). */
  protected readonly inlineLinkClass =
    'inline-flex min-h-11 items-center gap-1.5 text-t-14 font-semibold text-(--accent-primary) ' +
    'underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 ' +
    'focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';
  /** The rail's guide link, on the same recipe. */
  protected readonly docsLinkClass = `mt-2 ${this.inlineLinkClass}`;
  /** The agreement line by the submit button (AECI-2330), in the hint's style. From `sm` it
   *  takes the row's spare width, so the button keeps its width and never wraps. */
  protected readonly agreementLineClass = `${FIELD_HINT_CLASS} sm:flex-1`;
  /** The two links in the agreement line by the submit button (AECI-2330): in-text links
   *  at the hint's size, so they keep the inline-text exception to the target-size rule. */
  protected readonly agreementLinkClass =
    'inline-flex items-center gap-1 text-(--accent-primary) underline underline-offset-2 ' +
    'hover:text-(--accent-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 ' +
    'focus-visible:outline-(--accent-primary)';

  /** Absolute path to this (auth-gated) review form — the `?return=` target the
   *  sign-in pop-up threads into `/auth/login` so the visitor lands back here
   *  after authenticating (same shape as `ReviewCta.reviewPath`). */
  protected readonly reviewPath = computed(() => `/products/${this.product?.slug ?? ''}/review`);

  /** Set to the API response on a successful submit; flips to the confirmation. */
  protected readonly submitted = signal<SubmitReviewResponse | null>(null);

  /** True when the last submit attempt failed (network / 401 expired-session /
   *  server error). Surfaced as a non-blocking notice so the user can retry. */
  protected readonly submitFailed = signal(false);

  /** True when the last submit was rejected as a duplicate (`REVIEW_DUPLICATE`,
   *  409). A specific, non-blocking notice — NOT a `ValidationError` (which would
   *  disable submit) — so it mirrors `submitFailed` (AECI-260). */
  protected readonly submitDuplicate = signal(false);

  /** True when the last submit hit a rate limit (`RATE_LIMITED`, 429): the
   *  three-an-hour review cap or the per-minute write burst cap. Retrying at
   *  once fails again, so it gets its own "wait" notice (AECI-1256). */
  protected readonly submitRateLimited = signal(false);
  /** AECI-1623: the author holds a seat on a suspended vendor. A retry cannot help. */
  protected readonly submitSuspended = signal(false);

  // ── Already-reviewed guard (AECI-260, defense in depth) ───────────────────
  /** True while the browser-side post-hydration access probe runs (auth, then
   *  the "have I already reviewed this?" check). Starts `true` so SSR/pre-
   *  hydration paints a placeholder, never the full form (which would flash then
   *  swap out for an already-reviewed — or not-signed-in — visitor). */
  protected readonly checkingExisting = signal(true);
  /** The caller's existing review for this product, if any — gates the form. */
  protected readonly existingReview = signal<AccountReview | null>(null);

  // ── Sign-in gate ──────────────────────────────────────────────────────────
  /** True when the post-hydration probe finds no session: render the sign-in
   *  notice + pop-up instead of a fillable form. The route is redirect-gated
   *  SSR-side, but that only covers full-page loads — an in-app navigation or an
   *  expired cookie can still land an unauthenticated visitor here. */
  protected readonly needsSignIn = signal(false);
  /** The sign-in pop-up overlay. Opened imperatively from `reconcile()` (a plain
   *  method, never an `effect`) so `BrnDialog.open()`'s internal effect is legal
   *  (NG0602). Always present in the not-submitted template so this resolves. */
  private readonly signInDialog = viewChild(BrnDialog);
  /** The confirmation heading. A successful submit destroys the focused submit
   *  button with the form, so focus moves here and the confirmation is read
   *  out (AECI-829, WCAG 4.1.3). */
  private readonly successHeading = viewChild<ElementRef<HTMLElement>>('successHeading');
  private readonly overallList = viewChild<ElementRef<HTMLElement>>('overallList');
  private readonly onboardingList = viewChild<ElementRef<HTMLElement>>('onboardingList');
  private readonly yearsInput = viewChild<ElementRef<HTMLInputElement>>('yearsInput');

  // ── Aria control bridge / state signals (value is always an array) ────────
  /** Selected overall-rating star (bridged into the form). */
  protected readonly overallSel = signal<number[]>([]);
  /** Selected onboarding-rating star (bridged into the form). */
  protected readonly onboardingSel = signal<number[]>([]);
  /** Selected role option (optional; read at submit). */
  protected readonly roleSel = signal<Choice<RoleValue>[]>([]);
  /** Selected would-recommend option (optional; read at submit). */
  protected readonly recommendSel = signal<Choice<RecommendValue>[]>([]);
  /** Role combobox open state (two-way with `ngCombobox`). */
  protected readonly roleExpanded = signal(false);

  /** Raw years-using input (optional). Held as a string and parsed at submit. */
  protected readonly yearsUsing = signal('');
  /** Whether the years field has been blurred (gates its error display). */
  protected readonly yearsTouched = signal(false);

  /** Free-text firm/company (optional, AECI-284). Trimmed + nulled-if-blank at
   *  submit; feeds the home credibility strip's contributing-firms count. */
  protected readonly firm = signal('');

  protected readonly stars: readonly number[] = [1, 2, 3, 4, 5];

  protected readonly roleOptions: ReadonlyArray<Choice<RoleValue>> = [
    { value: 'practitioner', label: $localize`:@@reviews.role.practitioner:Practitioner` },
    { value: 'manager', label: $localize`:@@reviews.role.manager:Manager` },
    { value: 'IT', label: $localize`:@@reviews.role.IT:IT` },
    { value: 'exec', label: $localize`:@@reviews.role.exec:Executive` },
    { value: 'other', label: $localize`:@@reviews.role.other:Other` },
  ];

  protected readonly recommendOptions: ReadonlyArray<Choice<RecommendValue>> = [
    { value: 'yes', label: $localize`:@@reviews.recommend.yes:Yes` },
    { value: 'no', label: $localize`:@@reviews.recommend.no:No` },
    { value: 'maybe', label: $localize`:@@reviews.recommend.maybe:Maybe` },
  ];

  private readonly rolePlaceholder = $localize`:@@reviews.role.placeholder:Select a role`;
  /** Label shown in the combobox trigger — the chosen role or the placeholder. */
  protected readonly roleTriggerLabel = computed(
    () => this.roleSel()[0]?.label ?? this.rolePlaceholder,
  );

  /** True when a years value is present but not a whole number in [0, 50]. An
   *  empty field is valid (the field is optional). Gates the submit button. */
  protected readonly yearsInvalid = computed(() => this.parseYears() === 'invalid');

  private readonly model = signal<ReviewModel>({
    product_id: this.product?.id ?? '',
    rating_overall: 0,
    rating_onboarding: 0,
    title: '',
    body: '',
  });

  protected readonly form = form(this.model, (p) => validateStandardSchema(p, SubmitReviewSchema));

  constructor() {
    this.titleSvc.setTitle(this.metaTitle());
    // Utility write surface — keep it out of the index (mirrors request-form).
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });

    // Browser-only: gate the form on auth, then on the already-reviewed check
    // (AECI-260). Both run only after hydration so the cached SSR HTML is never
    // personalized. A null product is the 404 shell — nothing to check.
    afterNextRender(() => {
      if (this.product) void this.reconcile();
      else this.checkingExisting.set(false);
    });
  }

  /**
   * Post-hydration access gate. The route is redirect-gated SSR-side, but that
   * server redirect only fires on full-page loads — an in-app SPA navigation can
   * still land a never-signed-in visitor on this form. So before revealing it we
   * mirror the SSR gate's cheap session-cookie *presence* check: no cookie →
   * clearly not signed in → raise the sign-in pop-up instead of a fillable form.
   * A present-but-stale cookie falls through to the form, where the API's
   * `requireAuth` 401 stays the real backstop. When auth is unconfigured we also
   * degrade to showing the form, mirroring `ReviewCta`'s neutral degradation.
   */
  private async reconcile(): Promise<void> {
    if (this.auth.isConfigured() && !this.auth.hasSessionCookie()) {
      this.needsSignIn.set(true);
      this.checkingExisting.set(false);
      this.signInDialog()?.open();
      return;
    }
    // AECI-1296: pre-fill role and firm from the "About you" answers. Runs beside
    // the already-reviewed check, never blocks it, and never during SSR.
    void this.prefillFromProfile();
    await this.checkExisting();
  }

  /**
   * Pre-fill, never lock (`STAGE_1_SPEC.md` §4.8, AECI-1296). Role and firm take
   * the user's onboarding answers only while still empty, so a choice made
   * before the read lands is never overwritten. Both stay editable. The role
   * values are one list (`PrimaryRoleSchema`), so the mapping is one to one.
   * The profile's "I'd rather not say" (`undisclosed`) and the software company
   * roles (`vendor_*`) are not review roles and read as empty: the role control
   * is left for the reviewer to choose.
   * Browser-only (called from the post-hydration gate), so cached HTML never
   * carries a person's answers. Any failure leaves the form as it was.
   */
  private async prefillFromProfile(): Promise<void> {
    const details = await this.account.getProfile().then(
      (profile) => profile.details,
      () => undefined,
    );
    if (!details) return;
    const stored = details.primary_role === 'undisclosed' ? null : details.primary_role;
    const role = this.roleOptions.find((o) => o.value === stored);
    if (role && this.roleSel().length === 0) this.roleSel.set([role]);
    if (details.firm_name && this.firm().trim() === '') this.firm.set(details.firm_name);
  }

  /** Look up the caller's existing review for this product. On any failure the
   *  form is shown anyway — the API's `REVIEW_DUPLICATE` 409 is the backstop. */
  private async checkExisting(): Promise<void> {
    try {
      this.existingReview.set(await this.account.findMyReviewForProduct(this.product!.id));
    } catch {
      // Degrade to showing the form; submit still enforces the duplicate rule.
    } finally {
      this.checkingExisting.set(false);
    }
  }

  // ── Bridge handlers: write the chosen rating into the Signal Forms field ───
  protected onOverallChange(values: number[]): void {
    const v = values[0];
    if (v === undefined) return;
    this.form.rating_overall().value.set(v);
    this.form.rating_overall().markAsTouched();
  }

  protected onOnboardingChange(values: number[]): void {
    const v = values[0];
    if (v === undefined) return;
    this.form.rating_onboarding().value.set(v);
    this.form.rating_onboarding().markAsTouched();
  }

  /** Committing a role closes the popup (custom-select semantics). The value
   *  lives in `roleSel`; nothing to write into the form (optional field). */
  protected onRoleChange(): void {
    this.roleExpanded.set(false);
  }

  protected onYearsInput(event: Event): void {
    this.yearsUsing.set((event.target as HTMLInputElement).value);
  }

  protected onFirmInput(event: Event): void {
    this.firm.set((event.target as HTMLInputElement).value);
  }

  /** Parse the years field: `undefined` (empty), a number, or `'invalid'`. */
  private parseYears(): number | undefined | 'invalid' {
    const raw = this.yearsUsing().trim();
    if (raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 50) return 'invalid';
    return n;
  }

  /**
   * Submit stays enabled while an answer is bad (DESIGN.md "Submit stays
   * enabled", AECI-831): a disabled button left the tab order and gave no
   * reason. Pressing it shows every error and focuses the first bad field.
   * The years field sits outside the form model, so it is checked here.
   */
  protected async onSubmit(): Promise<void> {
    if (this.form().submitting()) return;
    this.submitFailed.set(false);
    this.submitDuplicate.set(false);
    this.submitRateLimited.set(false);
    this.submitSuspended.set(false);
    this.yearsTouched.set(true);
    if (this.yearsInvalid() && !this.form().invalid()) {
      this.yearsInput()?.nativeElement.focus();
      return;
    }
    await submit(this.form, {
      onInvalid: () => this.focusFirstInvalid(),
      action: async (f) => {
        try {
          this.submitted.set(await this.api.submitReview(this.buildInput(f().value())));
          afterNextRender(() => this.successHeading()?.nativeElement.focus(), {
            injector: this.injector,
          });
          // Analytics is consent-gated + fire-and-forget; never blocks the flow.
          if (this.product) this.analytics.reviewSubmitted(this.product.id);
        } catch (err) {
          // Surface as a retryable notice, not a form error — a `ValidationError`
          // here would mark the form invalid and block the retry (mirrors
          // request-form). A `REVIEW_DUPLICATE` (409) gets its own specific copy
          // (AECI-260), as does a `RATE_LIMITED` (429), which says to wait
          // (AECI-1256); everything else (network, 401 expired session, 5xx) is
          // the generic retry notice. All keep the form enabled.
          if (isReviewDuplicate(err)) this.submitDuplicate.set(true);
          else if (isRateLimited(err)) this.submitRateLimited.set(true);
          else if (isVendorSuspended(err)) this.submitSuspended.set(true);
          else this.submitFailed.set(true);
        }
        return undefined;
      },
    });
  }

  /** Focus the first bad field, top to bottom. The ratings are listboxes bound
   *  by `[(value)]`, not `[formField]`, so they take their roving option. */
  private focusFirstInvalid(): void {
    const f = this.form;
    if (f.rating_overall().invalid()) return focusListbox(this.overallList());
    if (f.rating_onboarding().invalid()) return focusListbox(this.onboardingList());
    if (f.title().invalid()) return f.title().focusBoundControl();
    if (f.body().invalid()) return f.body().focusBoundControl();
    if (this.yearsInvalid()) this.yearsInput()?.nativeElement.focus();
  }

  /** Merge the required form value with the optional control signals. */
  private buildInput(v: ReviewModel): SubmitReviewInput {
    const role = this.roleSel()[0]?.value;
    const recommend = this.recommendSel()[0]?.value;
    const years = this.parseYears();
    const firm = this.firm().trim();
    return {
      product_id: v.product_id,
      rating_overall: v.rating_overall,
      rating_onboarding: v.rating_onboarding,
      title: v.title,
      body: v.body,
      ...(role ? { role_at_company: role } : {}),
      ...(typeof years === 'number' ? { years_using: years } : {}),
      ...(recommend ? { would_recommend: recommend } : {}),
      ...(firm ? { reviewer_firm: firm } : {}),
    };
  }

  /** The chosen segment is solid Forest with a tick, the others plain (AECI-1807). */
  protected recommendClass(value: RecommendValue): string {
    return this.recommendSel()[0]?.value === value
      ? `${SEGMENT_CLASS} bg-(--accent-primary) text-(--surface-base)`
      : `${SEGMENT_CLASS} text-(--text-primary) hover:bg-(--surface-sunken) data-[active=true]:bg-(--surface-sunken)`;
  }

  /** Accessible name for a star option (e.g. "1 star" / "4 stars"). Built in TS
   *  because the value is dynamic — template `i18n` attrs must be static. */
  protected starLabel(n: number): string {
    return n === 1
      ? $localize`:@@reviews.rating.star.one:1 star`
      : $localize`:@@reviews.rating.star.other:${n}:count: stars`;
  }

  private metaTitle(): string {
    const name = this.product?.name;
    return name
      ? $localize`:@@reviews.metaTitle:Review ${name}:productName: · AEC Integrations`
      : $localize`:@@reviews.metaTitle.fallback:Write a review · AEC Integrations`;
  }
}

/** True when `err` is the API's `REVIEW_DUPLICATE` 409 — the only 409 the review
 *  endpoint emits. Leads with the structured error code (the browser
 *  `HttpErrorResponse.error` is the parsed `{ error: { code } }` envelope) and
 *  falls back to the bare 409 status. */
function isReviewDuplicate(err: unknown): boolean {
  if (!(err instanceof HttpErrorResponse)) return false;
  const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
  return code === ApiErrorCode.REVIEW_DUPLICATE || err.status === 409;
}

/** True when `err` is the API's `RATE_LIMITED` 429. Both the hourly review cap
 *  and the per-minute write limiter emit it. Leads with the structured error
 *  code and falls back to the bare 429 status. */
function isVendorSuspended(err: unknown): boolean {
  if (!(err instanceof HttpErrorResponse)) return false;
  const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
  return code === ApiErrorCode.VENDOR_SUSPENDED;
}

function isRateLimited(err: unknown): boolean {
  if (!(err instanceof HttpErrorResponse)) return false;
  const code = (err.error as { error?: { code?: unknown } } | null)?.error?.code;
  return code === ApiErrorCode.RATE_LIMITED || err.status === 429;
}

/** Focus a listbox's roving option (the one in the tab order), else its first. */
function focusListbox(list: ElementRef<HTMLElement> | undefined): void {
  const el = list?.nativeElement;
  const option =
    el?.querySelector<HTMLElement>('[role="option"][tabindex="0"]') ??
    el?.querySelector<HTMLElement>('[role="option"]');
  option?.focus();
}
