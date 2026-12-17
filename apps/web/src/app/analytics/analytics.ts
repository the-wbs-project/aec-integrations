/**
 * Client-side analytics (AECI-239 / §14.1, reworked for the two-mode consent
 * init in AECI-643 / `docs/POSTHOG_MIGRATION_SPEC.md` §3.3, decision D2) — the
 * typed PostHog event API the app calls, plus the boot of the SDK.
 *
 * Shape (the injectable-SDK-seam idiom used across the app):
 *   - The SDK is reached only through the injectable `POSTHOG_CLIENT_FACTORY`
 *     (default = the real dynamic `import('./posthog-sdk')`, which loads the
 *     self-contained `posthog-js/dist/module.full.no-external` bundle plus the
 *     web-vitals attribution build; see the decision block in
 *     `posthog-client.ts`); tests swap a fake so
 *     event payloads are asserted without loading the SDK.
 *   - Every custom event is gated on `'granted'` and merges the `locale`+`theme`
 *     dimensions (§14.1). Pageviews get the same dimensions via the
 *     super-properties the factory registers in PostHog's `loaded` callback.
 *   - Fire-and-forget: `capture` never awaits in a way that can throw into the
 *     caller — analytics MUST NOT break navigation or a form submit.
 *
 * ## Two tiers (§3.3)
 *
 * **Tier 2 — operational, every visitor.** The client boots at app bootstrap
 * for EVERYONE, DNT/GPC browsers included, with memory-only persistence and no
 * identifier. It carries errors, web vitals, and the `app_started` liveness
 * beacon. This is the PostHog counterpart of the consent-independent Datadog
 * RUM that stays live through the dual-run window (§AW-final retires RUM, not
 * this).
 *
 * **Tier 3 — product analytics, banner-gated.** On `consent.state() ===
 * 'granted'` the SAME client is upgraded in place (`upgrade()`): persistence
 * moves to localStorage, `$pageview` starts, and the 8-event catalog unlocks.
 * Decline, DNT and GPC all stay at Tier 2 — see `consent.ts`.
 *
 * ## Identity (AECI-649 / §AW8 — contract: `docs/ANALYTICS.md` §8)
 *
 * Three calls, each with its own reason to exist, all Tier 3:
 *
 *   - `identify(userId)` — the Supabase user id and nothing else. Never the
 *     email (§2): `identify()` already links the person, and copying the email
 *     into a property makes it searchable by anyone with project read.
 *   - `groupVendor({id, name})` — the B2B half. One vendor with four seats is
 *     ONE activated vendor, which a per-person count cannot approximate.
 *   - `resetIdentity()` — on logout, so the next anonymous session on that
 *     browser is not attributed to the person who just left.
 *   - `markInternal(userId)` — sets `is_internal = true` on the person when the
 *     signed-in profile is an admin (AECI-1053, `docs/ANALYTICS.md` §9). Both
 *     PostHog projects filter internal users on that property.
 *
 * `identify`, `groupVendor` and `markInternal` are **stored, not sent**, until consent is
 * granted. Both facts arrive on their own schedule and in either order (a
 * returning visitor is consented before the session resolves; a first-time
 * visitor signs in and accepts the banner afterwards), so a single effect
 * watches BOTH and fires when the pair is complete. Writing an identifier for a
 * visitor who declined would break the "no identifier is ever written
 * pre-consent" property the privacy policy states in writing (D2), and that
 * property is the whole reason Tier 2 exists.
 */
import { isPlatformBrowser } from '@angular/common';
import { Injectable, PLATFORM_ID, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';

import type { FoundVia } from '@aeci/shared';

import { analyticsDimensions } from './analytics-dimensions';
import { ConsentService } from './consent';
import {
  POSTHOG_CLIENT_FACTORY,
  TIER_3_PRODUCT_ANALYTICS_CONFIG,
  type PostHogClient,
} from './posthog-client';

/** Where a `product_viewed` was reached from (§14.1). */
export type ProductViewSource = 'search' | 'browse' | 'direct';

/**
 * Who an outbound link belongs to, recorded on `external_link_clicked` (AECI-933,
 * `docs/VENDOR_PERFORMANCE_SPEC.md` §3.2). Facts only: the Performance page decides
 * at read time whether a click counts as delivered, shared or elsewhere.
 *
 * Every property is always sent. An unknown owner is `null`, never omitted, so a
 * reader can tell "no owner" from "an event that predates the contract".
 */
export interface ExternalLinkContext {
  /** The vendor whose site the link leads to. `null` when it is unknown. */
  owner_vendor_id: string | null;
  /** `vendor` = the owner's own link to its own property. `aeci` = AECi's curated
   *  listing or docs fallback, shown when neither pair side has set its own. */
  link_origin: ExternalLinkOrigin;
  /** The kind of page the click came from. */
  source_entity_type: ExternalLinkSourceEntityType;
  /** That page's entity id. A pair is `canonicalPairIds(a, b).join(':')`. */
  source_entity_id: string;
  link_purpose: ExternalLinkPurpose;
}

export type ExternalLinkOrigin = 'vendor' | 'aeci';
export type ExternalLinkSourceEntityType = 'product' | 'vendor' | 'pair';
/** `connector` is reserved: no public page renders an external connector link
 *  today, because "Through {connector}" is an internal link. */
export type ExternalLinkPurpose =
  | 'website'
  | 'docs'
  | 'listing'
  | 'social'
  | 'pricing'
  | 'connector'
  | 'source';

/** Catalog index/listing surfaces — arriving from one means `source: 'browse'`. */
const BROWSE_ROOTS = new Set(['products', 'vendors', 'integrations', 'categories']);

/**
 * The Tier 2 liveness beacon (§3.3). Fired once per page load for every
 * visitor, so "did the browser plane reach PostHog at all?" is answerable
 * without waiting for an organic error. It had a Datadog RUM twin
 * (`aeci.app_started`) until AECI-651 removed the Datadog leg; this is now the
 * only browser-plane heartbeat.
 */
export const APP_STARTED_EVENT = 'app_started';

/**
 * PostHog's group type for a vendor account (`docs/ANALYTICS.md` §8). Exported
 * so the spec asserts the literal rather than restating it — a typo here would
 * mint a second, empty group type in the project that nothing ever reports on.
 */
export const VENDOR_GROUP_TYPE = 'vendor';

/**
 * The person property both PostHog projects filter internal users on
 * (AECI-858: the rule is "`is_internal` is not set"). Exported so the spec
 * asserts the literal. A typo here would tag a property no filter reads, and
 * the operator would silently count again (`docs/ANALYTICS.md` §9).
 */
export const INTERNAL_PERSON_PROPERTY = 'is_internal';

/**
 * Where a plan call to action sits (`plan_cta_clicked.placement`).
 */
export type PlanCtaPlacement = 'top' | 'card' | 'rail' | 'mobile_bar' | 'bottom';

/**
 * Which page a plan call to action sits on (`plan_cta_clicked.page`): the vendor
 * guide's Plans page
 * (`/docs/vendors/plans`) or the public vendor program page (`/vendor-program`).
 */
export type PlanCtaPage = 'docs_plans' | 'vendor_program';

/**
 * What opened the claim dialog (`claim_dialog_step.entry`, AECI-1293,
 * `VENDOR_PROGRAM_PAGE_SPEC.md` §15.7): a plan call to action's placement, or
 * `list_page`, the listing request page that embeds the flow (AECI-1474, §2.5).
 */
export type ClaimDialogEntry = PlanCtaPlacement | 'list_page';

/**
 * Which page the claim flow ran on (`claim_dialog_step.page`,
 * `listing_requested.page`): a plan call to action's page, or
 * `list_your_product`, `/vendor-program/list-your-product` (AECI-1474). Kept apart
 * from `PlanCtaPage` so `plan_cta_clicked` never reads the list page.
 */
export type ClaimDialogPage = PlanCtaPage | 'list_your_product';

/** A claim dialog step (`claim_dialog_step.step`). */
export type ClaimDialogStep = 'find' | 'you' | 'comments' | 'done';

/** Where a My stack action happened (AECI-2218): the product page's hero, or `/account/stack`. */
export type StackSurface = 'product_page' | 'stack_page';

/** What "Works with my stack" matches against (`stack_filter_changed.scope`, AECI-2219):
 *  the whole stack, one group, or several (AECI-2564). Never which, nor how many, nor
 *  "any" or "all". */
export type StackFilterScope = 'stack' | 'group' | 'groups';

/** The kind of edit on `/account/stack` (`stack_edited.change`, AECI-2218). */
export type StackEditChange =
  | 'item_removed'
  | 'item_moved'
  | 'group_created'
  | 'group_renamed'
  | 'group_deleted'
  | 'groups_reordered';

/**
 * The size of a reader's stack after an action: counts only. A My stack event never
 * carries a product id from the list, a group id or a group label
 * (`MY_STACK_SPEC.md` §4.4, `docs/ANALYTICS.md` §2).
 */
export interface StackCounts {
  readonly item_count: number;
  readonly group_count: number;
}

@Injectable({ providedIn: 'root' })
export class Analytics {
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly consent = inject(ConsentService);
  private readonly factory = inject(POSTHOG_CLIENT_FACTORY);
  private readonly router = inject(Router);

  /** Memoized client boot — runs at most once, in the browser, for all visitors. */
  private bootPromise: Promise<PostHogClient | null> | null = null;

  /**
   * Memoized `upgrade()`. A promise rather than a boolean flag because the
   * identity writes must be able to AWAIT the upgrade: `identify()` has to land
   * on a Tier 3 client, not race the `set_config` that moves persistence to
   * localStorage. A boolean guard returns instantly on the second caller, which
   * is exactly the caller that needs to wait.
   */
  private upgradePromise: Promise<void> | null = null;

  /**
   * The two Tier 3 identity facts, held until consent completes the pair.
   * Signals, not plain fields, so the identity effect re-runs when either
   * arrives — that is what makes the ordering work in both directions.
   */
  private readonly pendingUserId = signal<string | null>(null);
  private readonly pendingVendor = signal<{ id: string; name: string } | null>(null);
  /** The user id an admin-role profile was resolved for (AECI-1053). Only
   *  sent when it matches `pendingUserId`, so the tag lands on that person. */
  private readonly pendingInternalFor = signal<string | null>(null);

  /** What has actually been written to PostHog, so a re-navigation to
   *  `/vendor` or a second session probe does not re-send. */
  private identifiedAs: string | null = null;
  private groupedAs: string | null = null;
  private internalMarkedFor: string | null = null;

  /** The last `identify` write. `markInternalNow` awaits it so the `$set`
   *  lands on the identified person, not the anonymous one before it. */
  private identifyWrite: Promise<void> = Promise.resolve();

  /** The route the visitor was on BEFORE the current one — drives `source`. */
  private previousUrl: string | null = null;
  private currentUrl: string | null = null;

  constructor() {
    if (!this.isBrowser) return;

    // Track the previous in-app route so `productViewed` can classify its
    // source. NavigationEnd lands before the detail component's afterNextRender,
    // so `previousUrl` already reflects the prior route when the event fires.
    this.router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => {
        this.previousUrl = this.currentUrl;
        this.currentUrl = e.urlAfterRedirects;
      });

    // Tier 2 (§3.3): boot immediately, unconditionally, for every visitor —
    // no consent check, no DNT check. This is the operational slice.
    void this.boot()
      .then((client) => client?.capture(APP_STARTED_EVENT, { ...analyticsDimensions() }))
      .catch(() => undefined);

    // Tier 3 (§3.3): upgrade the SAME client the moment consent is granted (or
    // immediately, for a returning visitor whose decision is already stored).
    effect(() => {
      if (this.consent.state() === 'granted') void this.upgrade();
    });

    // Tier 3 identity (§AW8 / `docs/ANALYTICS.md` §8). ONE effect for both
    // halves, because both are the same shape of problem: a fact that is only
    // sendable once consent ALSO holds, and which can arrive before or after it.
    //
    //   consent → sign-in : the effect re-runs when `pendingUserId` is set.
    //   sign-in → consent : the effect re-runs when `consent.state()` flips.
    //
    // A signed-in visitor who declined the banner (or sends DNT/GPC) never
    // reaches the body, so no identifier is ever written for them — they stay
    // an anonymous Tier 2 visitor, which is D2's promise.
    effect(() => {
      if (this.consent.state() !== 'granted') return;
      const userId = this.pendingUserId();
      const vendor = this.pendingVendor();
      const internalFor = this.pendingInternalFor();
      if (userId) void this.identifyNow(userId);
      if (vendor) void this.groupVendorNow(vendor);
      if (userId && internalFor === userId) void this.markInternalNow(userId);
    });
  }

  // ─── Custom events (§14.1) ─────────────────────────────────────────────────

  /**
   * §14.1's `search_performed`, carrying the three fields re-homed from the
   * retired `aeci.search.query` Datadog RUM action (§3.9). Accepted narrowing,
   * stated in §3.8: the RUM action saw EVERY search; this event sees the
   * consented slice only.
   */
  searchPerformed(input: {
    query: string;
    results_count: number;
    results_products: number;
    results_vendors: number;
    filters_applied: readonly string[];
    status: string;
    duration_ms: number;
    results_bucket: string;
  }): void {
    this.capture('search_performed', {
      query: input.query,
      results_count: input.results_count,
      results_products: input.results_products,
      results_vendors: input.results_vendors,
      filters_applied: [...input.filters_applied],
      status: input.status,
      duration_ms: input.duration_ms,
      results_bucket: input.results_bucket,
    });
  }

  /**
   * The header autocomplete's `autocomplete_searched` (AECI-717): one per
   * debounced Algolia round-trip, including a superseded one. A distinct event
   * so `search_performed` keeps meaning one `/search` search. Tier 3, like every
   * custom event here. Carries no query text (`docs/ANALYTICS.md` §2).
   */
  autocompleteSearched(input: {
    status: string;
    duration_ms: number;
    results_bucket: string;
    superseded: boolean;
  }): void {
    this.capture('autocomplete_searched', {
      status: input.status,
      duration_ms: input.duration_ms,
      results_bucket: input.results_bucket,
      superseded: input.superseded,
    });
  }

  productViewed(productId: string): void {
    this.capture('product_viewed', { product_id: productId, source: this.navigationSource() });
  }

  /**
   * Pair-page view (AECI-935, VENDOR_PERFORMANCE_SPEC §3.4). The caller passes the
   * two product ids in canonical order (`canonicalPairIds`), so both URL
   * orientations emit the same pair. Consented-slice denominator, never a total.
   */
  integrationViewed(productAId: string, productBId: string): void {
    this.capture('integration_viewed', {
      product_a_id: productAId,
      product_b_id: productBId,
      source: this.navigationSource(),
    });
  }

  reviewSubmitted(productId: string): void {
    this.capture('review_submitted', { product_id: productId });
  }

  /** A reviewer added an update to one of their published reviews (AECI-1613).
   *  `rerated` says whether the update carried new ratings. The body text is never
   *  sent, as with `review_submitted`. */
  reviewUpdateSubmitted(input: { product_id: string; rerated: boolean }): void {
    this.capture('review_update_submitted', {
      product_id: input.product_id,
      rerated: input.rerated,
    });
  }

  /**
   * The "About you" onboarding form was saved (AECI-1296). Segment fields and a
   * count only: the firm name and the LinkedIn URL are personal data and are
   * never sent, so the input type cannot carry them. `source` is the surface:
   * `'welcome'` (first sign-in) or `'account'` (the `/account` card).
   */
  onboardingCompleted(input: OnboardingEventInput): void {
    this.capture('onboarding_completed', onboardingProperties(input));
  }

  /** The onboarding form was skipped or dismissed (AECI-1296). Same properties
   *  as {@link onboardingCompleted}, so the two events compare directly. */
  onboardingSkipped(input: OnboardingEventInput): void {
    this.capture('onboarding_skipped', onboardingProperties(input));
  }

  /** §14.1 names `vendor_id`, but the request form holds only `(target_type,
   *  slug)` and the response returns only `request_id` — so we record the
   *  honest client-available identifier (documented deviation, OBSERVABILITY.md). */
  /** AECI-1435: `confirmation_required` is true when the claim waits on the emailed
   *  link. `request_id` is then the pending id, which the claim takes on confirm. */
  /** AECI-1063: `found_via` is the "How did you find us?" channel, or `null`. Every
   *  key is copied by name, never spread, so the free-text follow-up can never
   *  reach an event (`docs/ANALYTICS.md` §2, §11b). The enum type is the allow-list. */
  claimRequested(input: {
    target_type: string;
    slug: string;
    request_id: string;
    confirmation_required: boolean;
    found_via: FoundVia | null;
  }): void {
    this.capture('claim_requested', {
      target_type: input.target_type,
      slug: input.slug,
      request_id: input.request_id,
      confirmation_required: input.confirmation_required,
      found_via: input.found_via,
    });
  }

  /**
   * The confirm button on `/claims/confirm` was pressed and answered (AECI-1435).
   * `kind` is `claim` or `listing`, null when the link resolved to nothing. `outcome`
   * is the page state it led to. `rejected` is a claim the account check stored
   * rejected at confirm. Never the token, the email, or the other company's name.
   */
  claimConfirmed(input: {
    kind: 'claim' | 'listing' | null;
    outcome:
      | 'confirmed'
      | 'already_confirmed'
      | 'rejected'
      | 'expired'
      | 'not_found'
      | 'gone'
      | 'error';
  }): void {
    this.capture('claim_confirmed', { kind: input.kind, outcome: input.outcome });
  }

  /**
   * A claim dialog step was shown (AECI-1293, `VENDOR_PROGRAM_PAGE_SPEC.md` §15.7),
   * once per showing, including the first. `path` is `found` (a catalog listing) or
   * `typed` (not listed), absent on `find`. Never the search text, a typed name, a
   * website or an email. Consent-gated like every event.
   */
  claimDialogStep(input: {
    step: ClaimDialogStep;
    page: ClaimDialogPage;
    entry: ClaimDialogEntry;
    path?: 'found' | 'typed';
  }): void {
    this.capture('claim_dialog_step', {
      step: input.step,
      page: input.page,
      entry: input.entry,
      ...(input.path ? { path: input.path } : {}),
    });
  }

  /**
   * A typed-in listing request the API accepted (`POST /api/requests/listing` → 201,
   * AECI-1293). Only the page: the name, website and email the visitor typed never
   * leave the form. The `listing_requests` table stays the authoritative count.
   */
  listingRequested(input: {
    page: ClaimDialogPage;
    confirmation_required: boolean;
    found_via: FoundVia | null;
  }): void {
    this.capture('listing_requested', {
      page: input.page,
      confirmation_required: input.confirmation_required,
      found_via: input.found_via,
    });
  }

  correctionRequested(input: { target_type: string; slug: string; request_id: string }): void {
    this.capture('correction_requested', { ...input });
  }

  /** Outbound click with its ownership facts (AECI-933). The spread keeps a `null`
   *  owner as a present key, which is the contract. */
  externalLinkClicked(input: { destination: string; source: string } & ExternalLinkContext): void {
    this.capture('external_link_clicked', { ...input });
  }

  /**
   * A successful mailing-list signup (`POST /api/subscribe` → `created`), fired
   * from the shared mailing-list signup band (AECI-326, extracted in AECI-327).
   * Consent-gated like every other event, so it records the *consented* funnel
   * only — the `mailing_list` D1 table and `aeci.email.send{template:landing-signup}`
   * remain the authoritative, consent-independent signup count. `source` identifies
   * the capture surface: `'mailing_list_band'` for the directory + detail mounts,
   * `'updates_page'` for `/updates`. `'home_closing_cta'` is retained for history
   * but no longer emitted (the home dropped the signup in AECI-1564). `found_via` (AECI-1063) is the "How did you find
   * us?" channel or `null`, copied by name, never the free-text detail.
   */
  mailingListSignup(input: { source: string; found_via: FoundVia | null }): void {
    this.capture('mailing_list_signup', {
      source: input.source,
      found_via: input.found_via,
    });
  }

  /**
   * A click on a plan call to action (`shared/plan-cta/`), on the vendor guide's
   * Plans page or the vendor program page. `placement` says which copy of the
   * button it was and `page` which page it sat on, so both can be compared. Every
   * click opens the claim dialog, so this counts opens, not claims. Consent-gated like
   * every event.
   */
  planCtaClicked(input: {
    plan: 'free' | 'managed';
    placement: PlanCtaPlacement;
    page: PlanCtaPage;
  }): void {
    this.capture('plan_cta_clicked', {
      plan: input.plan,
      placement: input.placement,
      page: input.page,
    });
  }

  // ─── My stack (AECI-2218, `docs/ANALYTICS.md` §4) ───────────────────────────
  //
  // Counts and outcomes only. Every key is copied by name, never spread, so a product
  // id from the list, a group id or a group label can never reach PostHog, even from a
  // caller holding a wider object (`MY_STACK_SPEC.md` §4.4, §5).
  //
  // AECI-2550: every one goes through `captureStack`, never `capture`. Its name starts
  // with `stack_`, which is what `before_send` keys on (`posthog-stack-scrubber.ts`):
  // a stack event from a product page, or any page that shows one product, is dropped
  // there, and the rest report a route template, not the address. A spec fails when a
  // `stack*` method skips this path.

  /** A product was saved to the reader's stack. `first_save` is true when the
   *  first-save notice showed with it. A save from the product hero
   *  (`surface: 'product_page'`) is called here too, and `before_send` drops it
   *  (AECI-2550), so only `stack_page` saves reach PostHog. */
  stackItemAdded(input: StackCounts & { surface: StackSurface; first_save: boolean }): void {
    this.captureStack('stack_item_added', {
      surface: input.surface,
      first_save: input.first_save,
      ...stackCountProperties(input),
    });
  }

  /** An edit on `/account/stack`, with the list's size after it. */
  stackEdited(input: StackCounts & { change: StackEditChange }): void {
    this.captureStack('stack_edited', { change: input.change, ...stackCountProperties(input) });
  }

  /** The reader deleted their whole list. The counts are what was deleted. */
  stackDeleted(input: StackCounts): void {
    this.captureStack('stack_deleted', stackCountProperties(input));
  }

  /** "Download my stack" was chosen. */
  stackDownloaded(input: StackCounts & { format: 'json' | 'csv' }): void {
    this.captureStack('stack_downloaded', { format: input.format, ...stackCountProperties(input) });
  }

  /**
   * "Works with my stack" on a browse page was turned on or off, or its scope changed
   * (AECI-2219). `scope` says whether it is the whole stack or one group, never which
   * group. Counts and on/off only.
   */
  stackFilterChanged(input: StackCounts & { enabled: boolean; scope: StackFilterScope }): void {
    this.captureStack('stack_filter_changed', {
      enabled: input.enabled,
      scope: input.scope,
      ...stackCountProperties(input),
    });
  }

  /** The vendor-totals control saved ("Leave me out" / "Count me in", AECI-2501). The
   *  event keeps its switch-era name. `excluded` is the new value. */
  stackTotalsSwitchChanged(input: { excluded: boolean }): void {
    this.captureStack('stack_totals_switch_changed', { excluded: input.excluded });
  }

  // ─── Identity (§AW8 / `docs/ANALYTICS.md` §8) ──────────────────────────────

  /**
   * Link this browser to the signed-in person (`docs/ANALYTICS.md` §8).
   *
   * `userId` MUST be the Supabase `auth.users` UUID — the JWT `sub` — because
   * that is exactly what the Worker side records as `posthogDistinctId`
   * (`packages/shared/src/posthog.ts`), and the two only join if they are the
   * same value. Nothing else is sent: no email, no display name, no user
   * properties at all (§2).
   *
   * Records the fact and returns. The write happens when consent is ALSO
   * granted — see the identity effect in the constructor. Safe to call on every
   * page load: the SDK's `identify` is a no-op when the distinct id is
   * unchanged (verified in `posthog-js@1.393.0`: no `$identify` event unless
   * `new_distinct_id !== previous_distinct_id`), and this service short-circuits
   * before even that.
   */
  identify(userId: string): void {
    if (!this.isBrowser || !userId) return;
    this.pendingUserId.set(userId);
  }

  /**
   * Associate the visitor with the vendor account whose dashboard they just
   * entered (`docs/ANALYTICS.md` §8).
   *
   * This is the reason PostHog groups exist in this project at all: it makes
   * "how many VENDORS activated" answerable. One vendor with four seats is one
   * activated vendor, and no per-person count can approximate that.
   *
   * Same consent gate and same store-then-send shape as {@link identify}.
   */
  groupVendor(vendor: { id: string; name: string }): void {
    if (!this.isBrowser || !vendor.id) return;
    this.pendingVendor.set({ id: vendor.id, name: vendor.name });
  }

  /**
   * Tag the signed-in person as internal (AECI-1053, `docs/ANALYTICS.md` §9).
   *
   * The caller decides who is internal: `AnalyticsIdentity` calls this only
   * when the live `GET /api/account` probe returns `role = 'admin'`. This
   * method only writes `is_internal = true`. It never writes `false`, and it
   * sends nothing else about the person (§2).
   *
   * Same consent gate and same store-then-send shape as {@link identify}. It is
   * also bound to the identified user: the write fires only while `userId` is
   * the id `identify()` recorded, so the tag cannot land on someone else.
   *
   * Sent through `setPersonProperties`, not as a `$set` riding `identify`.
   * `identify` sends no `$identify` when the distinct id is unchanged, so a
   * rider would fire once per browser and never reach an admin identified
   * before this shipped.
   */
  markInternal(userId: string): void {
    if (!this.isBrowser || !userId) return;
    this.pendingInternalFor.set(userId);
  }

  /**
   * Drop the PostHog identity on logout (`docs/ANALYTICS.md` §8).
   *
   * ## What `reset()` actually does, and what the client is left running
   *
   * Read out of `posthog-js@1.393.0` rather than assumed
   * (`lib/src/posthog-core.js`, `PostHog.prototype.reset`):
   *
   *   1. `consent.reset()` — removes the SDK's own `__ph_opt_in_out_<token>`
   *      key. AECi never writes that key (consent lives in `consent.ts` and
   *      `respect_dnt` is `false`), so the status lands on `PENDING`, and
   *      `isRejected()` is `PENDING && opt_out_capturing_by_default`, which is
   *      `false` by default. **The client is NOT opted out** — this is the step
   *      that would otherwise leave us Tier 1-dead, with `$exception` and
   *      `$web_vitals` silently stopped for the rest of the page's life.
   *   2. `persistence.clear()` + `sessionPersistence.clear()` — wipes every
   *      stored property, **including the `locale`/`theme` super-properties**
   *      registered in the factory's `loaded` callback and the `$groups` entry
   *      written by `group()`. That is why this method re-registers the
   *      dimensions afterwards: `docs/ANALYTICS.md` §3 says they ride EVERY
   *      event, and after a bare `reset()` they would silently stop riding
   *      `$pageview`, `$exception` and `$web_vitals` (custom events survive
   *      either way — `capture()` merges them per call).
   *   3. A fresh `distinct_id` is minted; `$device_id` is preserved (we do not
   *      pass `reset_device_id`), and `USER_STATE` goes back to `anonymous`.
   *   4. `reloadFeatureFlags()` — flags re-evaluate for the new anonymous user,
   *      which `FeatureFlags` picks up through its existing `onFeatureFlags`
   *      subscription.
   *
   * So the post-logout client is: **still capturing, no identity, dimensions
   * intact** — the operational floor is never lost. It is NOT downgraded to
   * Tier 2 config, and that is correct rather than an oversight: signing out
   * does not withdraw consent, so a consented, signed-out visitor is exactly a
   * consented anonymous visitor, which is a Tier 3 state with a fresh
   * anonymous id. Downgrading here would stop `$pageview` for someone who is
   * still consented.
   *
   * Awaited by every caller because all three logout paths follow it with a
   * hard `location.assign('/')`. The persistence writes are synchronous
   * localStorage calls, but they sit behind the memoized boot promise, so a
   * fire-and-forget call would be racing the navigation for a microtask.
   */
  async resetIdentity(): Promise<void> {
    if (!this.isBrowser) return;
    this.pendingUserId.set(null);
    this.pendingVendor.set(null);
    this.pendingInternalFor.set(null);
    this.identifiedAs = null;
    this.groupedAs = null;
    this.internalMarkedFor = null;
    try {
      const client = await this.boot();
      if (!client) return;
      client.reset();
      // Step 2 above: re-arm the required dimensions the clear() just dropped.
      client.register({ ...analyticsDimensions() });
    } catch {
      // Analytics MUST NOT break a logout.
    }
  }

  // ─── Tier 2 operational API (NOT consent-gated) ────────────────────────────

  /**
   * Report an application error as a PostHog `$exception` (§3.3, Tier 2).
   *
   * Deliberately NOT consent-gated: this is operational telemetry, the direct
   * analogue of the consent-independent Datadog RUM error stream, and it is
   * disclosed as strictly-necessary in the privacy policy. It carries no
   * identifier — Tier 2 persistence is memory-only.
   *
   * Called by `PosthogErrorHandler`; fire-and-forget and failure-swallowing,
   * because an error reporter that throws turns one bug into two.
   */
  captureException(error: unknown): void {
    if (!this.isBrowser) return;
    void this.boot()
      .then((client) => client?.captureException(error))
      .catch(() => undefined);
  }

  /**
   * The memoized Tier 2 client boot, shared with `FeatureFlags` (AECI-650).
   *
   * `createPostHogClient()` calls `posthog.init()` on the SDK's module
   * singleton, so exactly one owner may boot it: a second `init` is refused
   * with a console error ("You have already initialized posthog!") and the
   * second caller silently gets the first caller's configuration. Rather than
   * let a second service call the factory, everything that needs the client
   * borrows this promise.
   *
   * Resolves `null` on the server and whenever PostHog is unconfigured, which
   * is what makes a keyless tier deterministic: the SDK is never imported and
   * nothing is fetched.
   */
  client(): Promise<PostHogClient | null> {
    if (!this.isBrowser) return Promise.resolve(null);
    return this.boot();
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * The one path for a My stack event (AECI-2550). The `stack_` name is the contract:
   * `scrubStackEvent` in the `before_send` pipeline matches on it, drops the event on a
   * page that shows one product, and reduces the URL properties of the rest to a route
   * template. The check lives in the lazy SDK chunk, not here, so the initial bundle
   * does not grow.
   */
  private captureStack(event: `stack_${string}`, properties: Record<string, unknown>): void {
    this.capture(event, properties);
  }

  /** Gate on browser + consent, merge the required dimensions, fire-and-forget. */
  private capture(event: string, properties: Record<string, unknown>): void {
    if (!this.isBrowser || this.consent.state() !== 'granted') return;
    const enriched = { ...properties, ...analyticsDimensions() };
    void this.boot()
      .then((client) => client?.capture(event, enriched))
      .catch(() => undefined);
  }

  private boot(): Promise<PostHogClient | null> {
    return (this.bootPromise ??= this.factory());
  }

  /**
   * Tier 2 → Tier 3 upgrade, IN PLACE on the already-running client (§3.3): no
   * re-init, so the anonymous id and super-properties survive the switch to
   * localStorage persistence.
   *
   * `set_config` alone is not enough for pageviews. Verified against
   * `posthog-js@1.393.0`: `HistoryAutocapture.startIfEnabled()` is only called
   * from `initialize()`, and `_captureInitialPageview()` only from `_loaded()`
   * / `opt_in_capturing()`. So the upgrade explicitly (a) starts the history
   * patch — idempotent, it checks `__posthog_wrapped__` — and (b) captures the
   * page the visitor consented on.
   *
   * Known minor edge: `HistoryAutocapture._lastPathname` was seeded at init, so
   * navigating BACK to the page the SDK booted on right after granting consent
   * is suppressed as a same-path change. Every other navigation is captured.
   *
   * Memoized rather than flag-guarded so the identity writes can await it (see
   * {@link upgradePromise}).
   */
  private upgrade(): Promise<void> {
    return (this.upgradePromise ??= this.runUpgrade());
  }

  private async runUpgrade(): Promise<void> {
    try {
      const client = await this.boot();
      if (!client) return;
      client.set_config({ ...TIER_3_PRODUCT_ANALYTICS_CONFIG });
      client.historyAutocapture?.startIfEnabled();
      client.capture('$pageview', { ...analyticsDimensions() });
    } catch {
      // Analytics MUST NOT break the app.
    }
  }

  /**
   * Write the identity. Both writers await {@link upgrade} first so the call
   * lands on a Tier 3 client — consent is already granted when they run (the
   * effect gates on it), and the upgrade promise is therefore already in flight.
   *
   * The "already written" marker is set BEFORE the await, not after: the effect
   * can re-run (a second `identify()` from another page-load probe) while the
   * first write is still resolving, and two overlapping `$identify` captures
   * would be worse than one lost retry on a failing client.
   */
  private async identifyNow(userId: string): Promise<void> {
    if (this.identifiedAs === userId) return;
    this.identifiedAs = userId;
    this.identifyWrite = (async () => {
      try {
        await this.upgrade();
        const client = await this.boot();
        // The Supabase user id, alone. Never the email (§2).
        client?.identify(userId);
      } catch {
        // Analytics MUST NOT break the app.
      }
    })();
    await this.identifyWrite;
  }

  private async markInternalNow(userId: string): Promise<void> {
    if (this.internalMarkedFor === userId) return;
    this.internalMarkedFor = userId;
    try {
      await this.identifyWrite;
      const client = await this.boot();
      client?.setPersonProperties({ [INTERNAL_PERSON_PROPERTY]: true });
    } catch {
      // Analytics MUST NOT break the app.
    }
  }

  private async groupVendorNow(vendor: { id: string; name: string }): Promise<void> {
    if (this.groupedAs === vendor.id) return;
    this.groupedAs = vendor.id;
    try {
      await this.upgrade();
      const client = await this.boot();
      client?.group(VENDOR_GROUP_TYPE, vendor.id, { name: vendor.name });
    } catch {
      // Analytics MUST NOT break the app.
    }
  }

  private navigationSource(): ProductViewSource {
    const prev = this.previousUrl;
    if (!prev) return 'direct';
    const path = prev.split(/[?#]/, 1)[0] || '/';
    if (path === '/search' || path.startsWith('/search/')) return 'search';
    const segments = path.split('/').filter(Boolean);
    if (segments.length === 0) return 'browse'; // home
    if (segments.length === 1 && BROWSE_ROOTS.has(segments[0])) return 'browse';
    return 'direct';
  }
}

/** What the two onboarding events may carry (AECI-1296). No free text.
 *  `found_via` (AECI-2208) is the "How did you find us?" channel asked on
 *  the About you form, or `null`. Never its follow-up text (`docs/ANALYTICS.md` §11b). */
export interface OnboardingEventInput {
  readonly source: 'welcome' | 'account';
  readonly company_type: string | null;
  readonly company_size: string | null;
  readonly primary_role: string | null;
  readonly audience_count: number;
  readonly found_via: FoundVia | null;
}

/** Copy the allowed keys only, so an object that happens to carry `firm_name`,
 *  `linkedin_url` or `found_via_detail` can never leak them through a spread. */
function onboardingProperties(input: OnboardingEventInput): Record<string, unknown> {
  return {
    source: input.source,
    company_type: input.company_type,
    company_size: input.company_size,
    primary_role: input.primary_role,
    audience_count: input.audience_count,
    found_via: input.found_via,
  };
}

/** The two My stack counts, copied by name (AECI-2218). A wider object, such as the
 *  whole `MyStackResponse`, adds nothing else. */
function stackCountProperties(input: StackCounts): Record<string, number> {
  return { item_count: input.item_count, group_count: input.group_count };
}
