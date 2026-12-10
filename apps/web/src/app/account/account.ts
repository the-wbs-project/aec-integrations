import { DOCUMENT, DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { FormField, form, submit, validateStandardSchema } from '@angular/forms/signals';
import { Meta, Title } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';
import {
  BrnDialog,
  BrnDialogClose,
  BrnDialogContent,
  BrnDialogDescription,
  BrnDialogTitle,
  BrnDialogTrigger,
} from '@spartan-ng/brain/dialog';

import {
  ApiErrorCode,
  UpdateAccountSchema,
  type AccountProfileResponse,
  type AccountReview,
  type AccountReviewUpdate,
} from '@aeci/shared';

import { Analytics } from '../analytics/analytics';
import { AuthService } from '../auth/auth.service';
import { AccountApi } from './account-api';
import { ProfileDetailsForm } from './profile-details/profile-details-form';
import {
  EMPTY_DRAFT,
  draftFromDetails,
  draftToPatch,
  linkedInInvalid,
  type ProfileDetailsDraft,
} from './profile-details/profile-details-model';
import { ReviewStatusBadge } from './review-status-badge';
import { ReviewUpdatePanel } from './review-update-panel';
import { MyStackStore } from './stack/my-stack-store';
import { AecButton } from '../shared/button/button';
import { AecCard } from '../shared/card/card';
import {
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../shared/form-field/form-field-classes';
import { AecFormSubmit } from '../shared/form-field/form-submit';
import { AecEarlyInput } from '../shared/form-field/early-input';

/** Page size for the own-reviews list — matches the API default `perPage`. */
const REVIEWS_PER_PAGE = 24;

/**
 * `/account` (AECI-202 / Phase 5.11) — the signed-in user's account surface:
 * identity (email read-only from the session, editable display name), the
 * user's own reviews list (all statuses, AECI-225), and the GDPR **delete
 * account** flow (a confirmation dialog). Sign-out is deliberately NOT here
 * (AECI-986): it lives in the persistent account menu (desktop
 * `layout/user-menu.ts`, mobile `layout/nav-menu-account.ts`), both via the shared
 * `signOutAndGoHome` helper.
 *
 * Auth + cacheability: the SSR Worker 303s an unauthenticated visitor to
 * `/auth/login?return=/account` before this ever renders, and `/account` is
 * non-cacheable by the fail-closed default (`server-runtime.ts`). So SSR paints
 * the shell and the browser fetches identity in `afterNextRender` (mirroring
 * `LoginPage`) — the same-origin `/api/account` reads carry the session cookie,
 * which the API Worker's `requireAuth()` verifies. The own-reviews list
 * (`GET /api/account/reviews`, all statuses, AECI-225) loads the same
 * browser-only way, in parallel with identity.
 *
 * "About you" (AECI-1296, `docs/ACCOUNT_ONBOARDING_SPEC.md`): the shared
 * `ProfileDetailsForm` sits under the display name and saves on its own button.
 * While onboarding is `pending`, a "Tell us about yourself" card sits above the
 * profile. It is how an existing user, or one whose profile the AECI-770
 * self-heal created, is asked: nobody is ever redirected from here. "Not now"
 * records a skip, so the card does not come back.
 *
 * i18n / a11y: all copy is `i18n`/`$localize`; the delete confirmation uses
 * Spartan `BrnDialog` (focus trap + Escape + focus return).
 */
@Component({
  selector: 'aec-account-page',
  imports: [
    AecFormSubmit,
    AecButton,
    AecCard,
    DatePipe,
    FormField,
    AecEarlyInput,
    RouterLink,
    ProfileDetailsForm,
    ReviewStatusBadge,
    ReviewUpdatePanel,
    BrnDialog,
    BrnDialogClose,
    BrnDialogContent,
    BrnDialogDescription,
    BrnDialogTitle,
    BrnDialogTrigger,
  ],
  templateUrl: './account.html',
})
export class AccountPage {
  private readonly api = inject(AccountApi);
  private readonly auth = inject(AuthService);
  private readonly analytics = inject(Analytics);
  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);
  private readonly doc = inject(DOCUMENT);

  /** The fetched identity; null until the browser load resolves. */
  protected readonly profile = signal<AccountProfileResponse | null>(null);

  /** True while the initial identity fetch is in flight (browser only). */
  protected readonly loading = signal(true);

  /** True when the identity fetch failed (e.g. an expired session → 401). */
  protected readonly loadFailed = signal(false);

  /**
   * Text of the page's persistent `role="status"` region (AECI-829, WCAG 4.1.3).
   * The region sits outside every `@if`, so a screen reader is already watching
   * it when the loading text gives way to "loaded". The failure branches carry
   * their own `role="alert"`, so this stays empty for them.
   */
  protected readonly loadStatus = computed(() => {
    if (this.loading()) return $localize`:@@account.loadStatus.loading:Loading your account…`;
    if (this.profile()) return $localize`:@@account.loadStatus.loaded:Your account has loaded.`;
    return '';
  });

  /**
   * True when the API answered 503 `PROFILE_UNAVAILABLE` (AECI-770): the session
   * is fine but its profile could not be created yet. The page offers a retry,
   * not "sign in again", because signing in again does not help.
   */
  protected readonly profileUnavailable = signal(false);

  /** Display-name save feedback. */
  protected readonly saved = signal(false);
  protected readonly saveFailed = signal(false);

  /** "About you" answers and their save feedback (AECI-1296). */
  protected readonly draft = signal<ProfileDetailsDraft>(EMPTY_DRAFT);
  protected readonly aboutSaving = signal(false);
  protected readonly aboutSaved = signal(false);
  protected readonly aboutFailed = signal(false);
  protected readonly aboutInvalid = computed(() => linkedInInvalid(this.draft()));
  /** Text for the About you form's polite live region. */
  protected readonly aboutStatus = signal('');
  private readonly aboutForm = viewChild(ProfileDetailsForm);
  /** Show the onboarding card while the server still reports `pending`. */
  /** The display-name field and its error: the shared field recipe (AECI-1806). */
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly errorClass = FIELD_ERROR_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;

  /** The `lg` section nav's links (AECI-987). Plain anchors with absolute hrefs. */
  protected readonly navLinkClass =
    'block rounded-sm py-1.5 ps-4 font-medium text-(--text-secondary) no-underline ' +
    'transition-colors hover:text-(--accent-primary) focus-visible:outline-2 ' +
    'focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';

  protected readonly showOnboardingCard = computed(() => this.profile()?.onboarding === 'pending');

  // ─── My stack (AECI-2218, MY_STACK_SPEC.md §6) ───────────────────────────
  private readonly stackStore = inject(MyStackStore);
  /** The My stack card shows only while the API serves the list (not `404`, the switch off). */
  protected readonly stackOn = computed(() => this.stackStore.availability() === 'ready');
  /** "Leave my stack out of vendor totals". Optimistic, with a visible rollback. */
  protected readonly stackExcluded = signal(false);
  protected readonly stackSwitchSaving = signal(false);
  protected readonly stackSwitchFailed = signal(false);
  protected readonly stackSwitchStatus = signal('');

  /** Delete-account flow state. */
  protected readonly deleting = signal(false);
  protected readonly deleteFailed = signal(false);

  /** The caller's own reviews (all statuses), accumulated across pages. */
  protected readonly reviews = signal<readonly AccountReview[]>([]);
  /** Total matching reviews server-side — drives the "Load more" gate. */
  private readonly reviewsTotal = signal(0);
  /** The highest page number loaded so far (0 = none yet). */
  private readonly reviewsPage = signal(0);

  /** True while the initial reviews fetch is in flight (browser only). */
  protected readonly reviewsLoading = signal(true);
  /** True when the initial reviews fetch failed. */
  protected readonly reviewsFailed = signal(false);
  /** "Load more" in-flight / failed state (distinct from the initial load). */
  protected readonly loadingMoreReviews = signal(false);
  protected readonly loadMoreFailed = signal(false);

  /** No reviews to show once the initial load has settled successfully. */
  protected readonly reviewsEmpty = computed(
    () => !this.reviewsLoading() && !this.reviewsFailed() && this.reviews().length === 0,
  );
  /** More pages remain beyond what's currently displayed. */
  protected readonly hasMoreReviews = computed(() => this.reviews().length < this.reviewsTotal());

  private readonly model = signal<{ display_name: string }>({ display_name: '' });

  protected readonly form = form(this.model, (p) => {
    validateStandardSchema(p, UpdateAccountSchema);
  });

  constructor() {
    this.titleSvc.setTitle($localize`:@@account.metaTitle:Your account · AEC Integrations`);
    // User-specific utility page — never indexed.
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });

    // Browser-only: load identity + own reviews after hydration. During SSR the
    // shell paints the loading state; the page is auth-gated so a cookie is
    // always present. The two fetches are independent and run in parallel.
    afterNextRender(() => {
      void this.load();
      void this.loadReviews();
      void this.loadStack();
    });
  }

  /** Read the reader's stack for the switch. A `404` leaves the card hidden. */
  private async loadStack(): Promise<void> {
    await this.stackStore.load(true);
    this.stackExcluded.set(this.stackStore.settings()?.excluded_from_totals ?? false);
  }

  /** Flip "Leave my stack out of vendor totals" now, save, and put it back on failure. */
  protected async toggleStackTotals(): Promise<void> {
    if (this.stackSwitchSaving()) return;
    const previous = this.stackExcluded();
    const next = !previous;
    this.stackExcluded.set(next);
    this.stackSwitchFailed.set(false);
    this.stackSwitchSaving.set(true);
    try {
      const res = await this.stackStore.write(() => this.api.updateStackSettings(next));
      this.stackExcluded.set(res.settings.excluded_from_totals);
      this.analytics.stackTotalsSwitchChanged({ excluded: res.settings.excluded_from_totals });
      this.stackSwitchStatus.set(
        res.settings.excluded_from_totals
          ? $localize`:@@account.stack.totals.announceOn:Your stack will be left out of vendor totals from the next monthly total.`
          : $localize`:@@account.stack.totals.announceOff:Your stack will count toward vendor totals from the next monthly total.`,
      );
    } catch {
      this.stackExcluded.set(previous);
      this.stackSwitchFailed.set(true);
    } finally {
      this.stackSwitchSaving.set(false);
    }
  }

  private async load(): Promise<void> {
    this.loadFailed.set(false);
    this.profileUnavailable.set(false);
    try {
      const profile = await this.api.getProfile();
      this.profile.set(profile);
      this.model.set({ display_name: profile.display_name ?? '' });
      this.draft.set(draftFromDetails(profile.details));
      // `GET /api/account` may have just created the profile (the AECI-770
      // self-heal), and the reviews fetch that ran beside it would have 401'd.
      if (this.reviewsFailed()) void this.loadReviews();
    } catch (err) {
      if (isProfileUnavailable(err)) this.profileUnavailable.set(true);
      else this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  /** Retry the identity fetch after a `PROFILE_UNAVAILABLE` answer. */
  protected async retryLoad(): Promise<void> {
    this.loading.set(true);
    await this.load();
  }

  private async loadReviews(): Promise<void> {
    this.reviewsFailed.set(false);
    try {
      const res = await this.api.listReviews({ page: 1, perPage: REVIEWS_PER_PAGE });
      this.reviews.set(res.data);
      this.reviewsTotal.set(res.total);
      this.reviewsPage.set(1);
    } catch {
      this.reviewsFailed.set(true);
    } finally {
      this.reviewsLoading.set(false);
    }
  }

  /** Append the next page of reviews. Imperative browser fetch on click. */
  protected async loadMoreReviews(): Promise<void> {
    if (this.loadingMoreReviews()) return;
    this.loadingMoreReviews.set(true);
    this.loadMoreFailed.set(false);
    const page = this.reviewsPage() + 1;
    try {
      const res = await this.api.listReviews({ page, perPage: REVIEWS_PER_PAGE });
      this.reviews.update((cur) => [...cur, ...res.data]);
      this.reviewsTotal.set(res.total);
      this.reviewsPage.set(page);
    } catch {
      this.loadMoreFailed.set(true);
    } finally {
      this.loadingMoreReviews.set(false);
    }
  }

  /** AECI-1613: append the reviewer's new pending update to its row, so the row
   *  lists it and hides "Add an update" until AECi decides. */
  protected onUpdateSubmitted(reviewId: string, update: AccountReviewUpdate): void {
    this.reviews.update((cur) =>
      cur.map((r) => (r.id === reviewId ? { ...r, updates: [...(r.updates ?? []), update] } : r)),
    );
  }

  /** Save stays pressable (DESIGN.md "Submit stays enabled", AECI-831). A bad
   *  name shows its error and takes focus. */
  protected async onSaveName(): Promise<void> {
    if (this.form().submitting()) return;
    this.saved.set(false);
    this.saveFailed.set(false);
    await submit(this.form, {
      onInvalid: (f) => f.display_name().focusBoundControl(),
      action: async (f) => {
        const displayName = f().value().display_name.trim();
        try {
          const updated = await this.api.updateProfile({ display_name: displayName });
          this.profile.set(updated);
          this.model.set({ display_name: updated.display_name ?? '' });
          this.saved.set(true);
        } catch {
          // Notice, not a form error — keep the button enabled so the user can retry.
          this.saveFailed.set(true);
        }
        return undefined;
      },
    });
  }

  /** Save the "About you" answers. A first save also completes onboarding. */
  protected async onSaveAbout(): Promise<void> {
    if (this.aboutSaving()) return;
    // Save stays pressable. An invalid answer shows its error and takes focus.
    if (this.aboutForm()?.revealErrors() || this.aboutInvalid()) return;
    this.aboutSaving.set(true);
    this.aboutSaved.set(false);
    this.aboutFailed.set(false);
    const patch = draftToPatch(this.draft());
    const completing = this.profile()?.onboarding === 'pending';
    try {
      const updated = await this.api.updateProfile({
        ...patch,
        ...(completing ? { onboarding: 'completed' as const } : {}),
      });
      this.profile.set(updated);
      this.draft.set(draftFromDetails(updated.details));
      this.aboutSaved.set(true);
      if (completing) {
        this.analytics.onboardingCompleted({
          source: 'account',
          company_type: patch.company_type ?? null,
          company_size: patch.company_size ?? null,
          primary_role: patch.primary_role ?? null,
          audience_count: patch.audience_ids?.length ?? 0,
          found_via: patch.found_via || null,
        });
      }
    } catch {
      this.aboutFailed.set(true);
    } finally {
      this.aboutSaving.set(false);
    }
  }

  /** "Not now" on the onboarding card: record the skip so it stays dismissed. */
  protected async onDismissOnboarding(): Promise<void> {
    const current = this.profile();
    if (!current) return;
    // Hide at once. The write is best effort: a failure only means the card
    // shows again on the next visit.
    this.profile.set({ ...current, onboarding: 'skipped' });
    try {
      await this.api.updateProfile({ onboarding: 'skipped' });
      this.analytics.onboardingSkipped({
        source: 'account',
        company_type: null,
        company_size: null,
        primary_role: null,
        audience_count: 0,
        found_via: null,
      });
    } catch {
      /* best effort, see above */
    }
  }

  /** "Answer now" on the card: move focus to the About you section. A focus
   *  call, not a `#fragment` link, because `<base href>` breaks bare fragments. */
  protected focusAbout(): void {
    const heading = this.doc.getElementById('account-about-heading');
    heading?.scrollIntoView({ block: 'start', behavior: 'instant' });
    heading?.focus();
  }

  /** Confirmed from the dialog. Deletes the account, signs out, redirects home. */
  protected async onConfirmDelete(): Promise<void> {
    this.deleting.set(true);
    this.deleteFailed.set(false);
    try {
      await this.api.deleteAccount();
    } catch {
      this.deleting.set(false);
      this.deleteFailed.set(true);
      return;
    }
    // Best-effort: clear the now-stale session, then leave for home. A signOut
    // failure here must NOT block the redirect — the account is already gone and
    // the API 401s the orphaned JWT.
    try {
      await this.auth.signOut();
    } catch {
      /* ignore — the account is deleted; redirect regardless */
    }
    // Not `signOutAndGoHome`: that helper aborts the redirect when `signOut()`
    // throws, and here the account is already gone so the redirect is
    // unconditional. The identity reset is not optional either way — this is
    // the ONE case where a stale localStorage distinct id would outlive the
    // person it names (`docs/ANALYTICS.md` §8).
    await this.analytics.resetIdentity();
    this.redirectHome();
  }

  private redirectHome(): void {
    globalThis.location.assign('/');
  }
}

/** The API's 503 `PROFILE_UNAVAILABLE` envelope (`docs/API_CONTRACTS.md` §4). */
function isProfileUnavailable(err: unknown): boolean {
  if (!(err instanceof HttpErrorResponse) || err.status !== 503) return false;
  const body = err.error as { error?: { code?: unknown } } | null;
  return body?.error?.code === ApiErrorCode.PROFILE_UNAVAILABLE;
}
