import { z } from 'zod';

import { LinkRefSchema, PageQuerySchema, paginatedResponseSchema } from './common';
import { FOUND_VIA_DETAIL_MAX, FoundViaSchema, type FoundVia } from './found-via';
import {
  CompanySizeSchema,
  CompanyTypeSchema,
  LinkedInProfileUrlSchema,
  MAX_FIRM_NAME_LENGTH,
  MAX_PROFILE_AUDIENCES,
  ProfilePrimaryRoleSchema,
  type CompanySize,
  type CompanyType,
  type OnboardingState,
  type ProfilePrimaryRole,
} from './profile-details';
import { AccountReviewUpdateSchema } from './review-updates';
import { ReviewStatusSchema } from './reviews';

/**
 * Account contracts (AECI-202 / Phase 5.11): the signed-in user's own account
 * surface — read identity, edit the display name, and the GDPR right-to-erasure
 * delete. These back `apps/web/src/app/account/` and the `GET`/`PATCH`/`DELETE
 * /api/account` handlers (`apps/api/src/routes/account.ts`).
 *
 * `STAGE_1_PHASE_5_SPEC.md` §6 / `API_CONTRACTS.md` §6.8. `email` is read-only —
 * it comes from the verified session JWT, never a body field — so it is absent
 * from `UpdateAccountSchema`. The `GET`/`PATCH` shapes are a Phase-5.11 addition
 * beyond §6.8 (which documents only `DELETE`); flagged for doc reconciliation.
 *
 * i18n note: this package is framework-agnostic (no `$localize`), so the Zod
 * messages here are plain English for API consumers / logs. The Angular form
 * renders its own `$localize` copy keyed off field validity (ADR 0009).
 */

// ─── Profile read / update ──────────────────────────────────────────────────

/** The longest `profiles.display_name` the API writes. `UpdateAccountSchema`
 *  enforces it on the user's own edit, and the claim grant (AECI-1280) skips a
 *  claimant name longer than this rather than truncating it. */
export const DISPLAY_NAME_MAX_LENGTH = 80;

/**
 * Mutable profile fields for `PATCH /api/account`. Present-key semantics
 * throughout: an omitted key is left unchanged, so each caller sends only what
 * it owns.
 *
 * `display_name` is nullable so the user can clear it back to the "Verified
 * reviewer" fallback. The server trims and rejects `''`-after-trim (min length
 * 1); pass an explicit `null` to clear.
 *
 * The "About you" fields (AECI-1296, `docs/ACCOUNT_ONBOARDING_SPEC.md`) land in
 * the `profile_details` side table. Each is nullable so it can be cleared.
 * `firm_name` and `linkedin_url` treat a blank string as a clear too, because
 * that is what an emptied text input sends. `audience_ids` REPLACES the stored
 * set; `[]` clears it. `onboarding` records the form's outcome and is sent once,
 * by the save or the skip on `/welcome` or the `/account` card.
 *
 * `found_via` / `found_via_detail` (AECI-2208) are the "How did you find AEC
 * Integrations?" answer, asked on `/welcome` and `/account` (`docs/ANALYTICS.md` §11b). They
 * move as a pair: when `found_via` is present the server runs `normalizeFoundVia`
 * and writes both columns, so `''` or `null` clears both. A `found_via_detail`
 * without `found_via` is rejected, because a detail alone has no channel.
 */
export const UpdateAccountSchema = z
  .object({
    display_name: z
      .string()
      .trim()
      .min(1, 'Display name must be at least 1 character.')
      .max(DISPLAY_NAME_MAX_LENGTH, 'Keep your display name under 80 characters.')
      .nullable()
      .optional(),
    /** The remembered Cards/Table listing preference (`?view=` on `/products` +
     *  taxonomy browse). `null` clears it back to the site default (`cards`).
     *  Present-key semantics: omitted = leave unchanged, so a toggle click
     *  PATCHes ONLY this field without having to re-send the display name. */
    listing_view_preference: z.enum(['cards', 'table']).nullable().optional(),
    company_type: CompanyTypeSchema.nullable().optional(),
    company_size: CompanySizeSchema.nullable().optional(),
    primary_role: ProfilePrimaryRoleSchema.nullable().optional(),
    firm_name: z
      .string()
      .trim()
      .max(MAX_FIRM_NAME_LENGTH, 'Keep the firm name under 100 characters.')
      .transform((value) => (value === '' ? null : value))
      .nullable()
      .optional(),
    linkedin_url: LinkedInProfileUrlSchema.nullable().optional(),
    audience_ids: z
      .array(z.string().uuid())
      .max(MAX_PROFILE_AUDIENCES, 'Pick at most 10 audiences.')
      .optional(),
    onboarding: z.enum(['completed', 'skipped']).optional(),
    found_via: z
      .union([z.literal(''), FoundViaSchema])
      .nullable()
      .optional(),
    found_via_detail: z
      .string()
      .trim()
      .max(FOUND_VIA_DETAIL_MAX, `Keep this under ${FOUND_VIA_DETAIL_MAX} characters.`)
      .nullable()
      .optional(),
  })
  .refine((v) => Object.values(v).some((value) => value !== undefined), {
    message: 'Provide at least one updatable field.',
  })
  .refine((v) => v.found_via_detail === undefined || v.found_via !== undefined, {
    message: 'Send found_via with found_via_detail.',
    path: ['found_via_detail'],
  });
export type UpdateAccountInput = z.infer<typeof UpdateAccountSchema>;

/** Returned by `GET /api/account` and `PATCH /api/account`. `email` is read-only
 *  (from the session JWT); `display_name` is null when unset. `role` is the
 *  caller's own `profiles.role` (e.g. `'admin'` / `'reviewer'`), re-fetched from
 *  the verified session on every request — the web client reads it to decide
 *  whether to surface admin affordances (AECI-259).
 *
 *  `pending_reviews` (AECI-617) is the moderation-queue count for the header
 *  account menu's badge, and is non-null ONLY for `role === 'admin'` — it is the
 *  same aggregate `GET /api/admin/summary` serves. It rides along here so the
 *  header resolves "am I an admin, and how many reviews are waiting?" in ONE
 *  round trip instead of two; the second hop cost a redundant JWKS verify plus a
 *  second `profiles` read, and its latency was the visible delay before the
 *  Admin affordance appeared. A non-admin gets `null` and never touches the
 *  admin-gated endpoint.
 *
 *  `pending_requests` / `pending_claims` (AECI-922) ride along on the identical
 *  terms, because the header badge stopped being a review count: it now shows
 *  the SUM of the three Operations queues, matching the console's own Operations
 *  trigger. Shipping only `pending_reviews` here would leave the header showing
 *  a smaller number than `/admin` for the same backlog. All three come from one
 *  server-side implementation (`apps/api/src/lib/admin-queue-counts.ts`), and
 *  `pending_requests` is corrections-ONLY — requests and claims are one table
 *  split by `kind`, so an all-kinds count would double every open claim in the
 *  sum. All three are `null` together for a non-admin; none is ever a `0` that
 *  means "not allowed to know".
 *
 *  `role` also answers the vendor portal's door: the web client reads it through
 *  one shared probe (`auth/role-status.ts`), so a signed-in page load makes a
 *  single account request no matter how many role-gated affordances the header
 *  carries. */
export interface AccountProfileResponse {
  user_id: string;
  email: string | null;
  display_name: string | null;
  /** The signed-in user's remembered Cards/Table listing preference, or `null`
   *  when they never toggled. Read post-hydration by the listing view controller
   *  (`listing-view.ts`) to seed `?view=`; never an SSR input (cache-neutral). */
  listing_view_preference: 'cards' | 'table' | null;
  role: string;
  pending_reviews: number | null;
  pending_requests: number | null;
  pending_claims: number | null;
  pending_reindex: number | null;
  /** Open AECi-routed integration field contests (AECI-1008). Optional for the
   *  same skew reason as `AdminSummaryResponse.pending_contests`; the server
   *  always sends it, `null` for a non-admin like the others. */
  pending_contests?: number | null;
  /** Pending vendor replies to reviews (AECI-1177). Optional for the same skew
   *  reason; `null` for a non-admin. */
  pending_review_responses?: number | null;
  /** Pending reviewer updates to published reviews (AECI-1613). Optional for the
   *  same skew reason; `null` for a non-admin. */
  pending_review_updates?: number | null;
  /** The "About you" answers (AECI-1296). Optional for deploy skew only: the
   *  server always sends it. Every field is `null` until answered. Private to
   *  the user and the admin user detail. */
  details?: AccountProfileDetails;
  /** Where the user stands with the onboarding form. `pending` until they save
   *  or skip it. Optional for deploy skew; a reader treats absent as "do not
   *  prompt". */
  onboarding?: OnboardingState;
  /** The identity provider's name for the user (`user_metadata.full_name`, else
   *  `name`, from the verified session JWT), or `null`. Seeds the display-name
   *  field on `/welcome` when `display_name` is empty. Never written by the API.
   *  Optional for deploy skew. */
  suggested_display_name?: string | null;
}

/** The "About you" answers on the account read shapes (AECI-1296). */
export interface AccountProfileDetails {
  company_type: CompanyType | null;
  company_size: CompanySize | null;
  primary_role: ProfilePrimaryRole | null;
  firm_name: string | null;
  linkedin_url: string | null;
  /** `taxonomy_audiences.id` values. Empty when none are chosen. */
  audience_ids: string[];
  /** AECI-2208: the "How did you find AEC Integrations?" channel, or `null`. A
   *  stored value outside the vocabulary reads as `null`. */
  found_via: FoundVia | null;
  /** AECI-2208: the follow-up answer, or `null`. */
  found_via_detail: string | null;
}

// ─── Delete (GDPR erasure) ──────────────────────────────────────────────────

/** Returned by `DELETE /api/account` (API_CONTRACTS §6.8). */
export interface DeleteAccountResponse {
  message: string;
}

// ─── Own reviews list (AECI-225 / Phase 5.11) ────────────────────────────────

/**
 * Reviewer-scoped reviews contract (AECI-225): the query, item, and envelope for
 * `GET /api/account/reviews` — the signed-in user's OWN submitted reviews on
 * `/account`. Source of truth is `STAGE_1_PHASE_5_SPEC.md` §6.1 / `API_CONTRACTS.md`
 * §6.8. The endpoint is auth-gated and scoped server-side to
 * `reviewer_id = session.userId` (never a client-supplied id).
 *
 * Unlike the public `PublicReview` (approved-only, no PII), this list returns the
 * caller's reviews in **every** status (`pending` / `approved` / `rejected`) plus
 * `rejection_reason`, so the user can see where each review stands. It is a
 * different slice from the admin `AdminReview` too — no `reviewer_email`,
 * `toxicity_score`, `locale`, or moderation columns (the author has no need for,
 * and no right to, those admin-only signals).
 *
 * Pagination is **page-based** (`PageQuerySchema`), consistent with every other
 * list endpoint (Phase 2 Spec §7.3) — the issue's "cursor" wording is a deviation
 * noted in `API_CONTRACTS.md` §6.8. Order is fixed newest-first server-side, so
 * there is no `sort` param.
 *
 * `product_id` (AECI-260) is an optional filter that **narrows** the caller's own
 * list to a single product — it never widens scope (reviewer scope stays
 * server-set to `session.userId`). It powers the "have I already reviewed this
 * product?" prevention check behind the personalized review CTA + the form-route
 * guard (`STAGE_1_PHASE_5_SPEC.md` §5.5).
 */
export const AccountReviewsQuerySchema = PageQuerySchema.extend({
  product_id: z.string().uuid().optional(),
});
export type AccountReviewsQuery = z.infer<typeof AccountReviewsQuerySchema>;

/** A single own-review row for `GET /api/account/reviews`. `product` is the
 *  hydrated `{ id, name, slug }` ref so the card links to the product; the two
 *  ratings echo what the user submitted. `rejection_reason` is non-null only on
 *  a `rejected` review, `removal_reason` and `removed_at` only on a `removed` one
 *  (AECI-1643), `withdrawn_at` only on a `withdrawn` one (AECI-2339). `updates` are the reviewer's own updates (AECI-1613). */
export const AccountReviewSchema = z.object({
  id: z.string().uuid(),
  product: LinkRefSchema,
  rating_overall: z.number().int().min(1).max(5),
  rating_onboarding: z.number().int().min(1).max(5),
  title: z.string(),
  status: ReviewStatusSchema,
  rejection_reason: z.string().nullable(),
  /** Optional for deploy skew (AECI-1643). */
  removed_at: z.string().datetime().nullable().optional(),
  removal_reason: z.string().nullable().optional(),
  /** Set only on a `withdrawn` review (AECI-2339). The operator's note is
   *  admin-only and is not on this row. Optional for deploy skew. */
  withdrawn_at: z.string().datetime().nullable().optional(),
  created_at: z.string().datetime(),
  /** The reviewer's updates to this review, every status, oldest first
   *  (AECI-1613). Only an `approved` review takes one. `.default([])` for deploy
   *  skew. */
  updates: z.array(AccountReviewUpdateSchema).default([]),
});
export type AccountReview = z.infer<typeof AccountReviewSchema>;

/** Paginated envelope for `GET /api/account/reviews`. Plain
 *  `PaginatedResponse<AccountReview>`. */
export const AccountReviewsResponseSchema = paginatedResponseSchema(AccountReviewSchema);
export type AccountReviewsResponse = z.infer<typeof AccountReviewsResponseSchema>;
