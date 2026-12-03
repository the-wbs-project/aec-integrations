import { z } from 'zod';

import { LinkRefSchema, PageQuerySchema, paginatedResponseSchema } from './common';
import { PrimaryRoleSchema } from './profile-details';

/**
 * The §5.5 ratings-visibility gate: a product's aggregate rating averages
 * (`rating_overall_avg` / `rating_onboarding_avg`) are only shown once it has at
 * least this many **approved** reviews. Below the threshold a single-review
 * average is statistically misleading, so the averages are withheld (nulled) and
 * the UI shows an empty state instead.
 *
 * One source of truth for the rule, shared across every surface that enforces it:
 * the API detail + list mappers (`apps/api/src/lib/drizzle-helpers.ts`), the
 * `rating` sort tiebreaker (`apps/api/src/lib/sort.ts`), and the web
 * `RatingSummary` card/table component (`apps/web/src/app/reviews/rating-summary.ts`).
 */
export const RATING_VISIBILITY_MIN_REVIEWS = 5;

/**
 * Review-submission contract (AECI-197 / Phase 5.6): the body and response for
 * `POST /api/reviews`, the first authenticated user write in the product.
 *
 * Source of truth is `docs/API_CONTRACTS.md` §6.6 and the `reviews` table
 * (`STAGE_1_PHASE_5_SPEC.md` §5.2 / the baseline migration). The endpoint is an
 * auth-gated insert of a `status='pending'` row for the Phase 5 moderation
 * pipeline to pick up.
 *
 * Server-set, never-client-supplied columns are deliberately ABSENT from the
 * schema: `reviewer_id` (the verified token `sub`, set by `requireAuth()`),
 * `status` (always `'pending'`), and `locale` (resolved from the trusted
 * `x-aeci-locale` header → `DEFAULT_LOCALE`, see `routes/reviews.ts`). The
 * client supplies only the fields below.
 *
 * i18n note: this package is framework-agnostic (no `$localize`), so the
 * messages here are plain English for API consumers / logs. The Angular review
 * form (Phase 5.9) never renders them — it shows `$localize` copy keyed off
 * field validity, mirroring the `requests.ts` pattern. See ADR 0009.
 */

/** Wire body for `POST /api/reviews`. Matches `API_CONTRACTS.md` §6.6 exactly. */
export const SubmitReviewSchema = z.object({
  product_id: z.string().uuid(),
  rating_overall: z.number().int().min(1).max(5),
  rating_onboarding: z.number().int().min(1).max(5),
  title: z.string().min(5).max(100),
  body: z.string().min(50).max(2000),
  // The same list as the onboarding `primary_role` (AECI-1296), so the review
  // form's pre-fill maps one to one.
  role_at_company: PrimaryRoleSchema.optional(),
  years_using: z.number().int().min(0).max(50).optional(),
  would_recommend: z.enum(['yes', 'no', 'maybe']).optional(),
  // Optional free-text firm/company (AECI-284). The handler trims it and stores
  // null for a blank/whitespace-only value; it feeds the home credibility
  // strip's distinct contributing-firms count (never shown on the public review).
  reviewer_firm: z.string().max(100).optional(),
});
export type SubmitReviewInput = z.infer<typeof SubmitReviewSchema>;

/** 201 envelope for `POST /api/reviews`. `message` is a user-facing,
 *  locale-appropriate acknowledgment; `status` is always `'pending'`. */
export type SubmitReviewResponse = {
  id: string;
  status: 'pending';
  message: string;
};

/**
 * The moderation lifecycle of a review. A submitted review enters `pending`;
 * an admin moves it to `approved` or `rejected` (§7.2), and may later take an
 * `approved` review down to `removed` (AECI-1643, `STAGE_1_SPEC.md` §22.1).
 * `removed` is final. Since AECI-2339 (ruling 83) an operator may also move a
 * `pending` or `approved` review to `withdrawn` at its reviewer's request. That is
 * final too, and it is not a moderation removal. Extracted here so the admin queue, the account-reviews
 * list, and the frontend status badge all share one source of truth rather than
 * re-declaring the enum inline. The D1 CHECK also admits `archived`, which no
 * route writes and no surface lists (§17).
 */
export const ReviewStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'removed',
  'withdrawn',
]);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

/**
 * One published vendor reply as a visitor reads it (`API_CONTRACTS.md` §6.6,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.14). `PublicReview.vendor_responses` is an
 * array of these (AECI-1178). The vendor list uses it for the co-owners' published
 * replies (`other_responses`, AECI-1176).
 *
 * A reply appears only when it is `published`, its review is `approved`, and its
 * vendor still owns the product (§11c.11). Ordered `published_at ASC, id ASC`.
 * No author, no seat, no moderation field.
 *
 * It lives here, not in `review-responses.ts`, because `PublicReviewSchema` needs
 * it and `review-responses.ts` already imports this module. A schema in each file
 * would be an import cycle that reads an uninitialised `const`.
 */
export const PublicVendorResponseSchema = z.object({
  vendor_slug: z.string(),
  /** `vendors.company_name`. */
  vendor_name: z.string(),
  /** Plain text, line breaks kept. Never parsed as Markdown or HTML. */
  body: z.string(),
  published_at: z.string().datetime(),
});
export type PublicVendorResponse = z.infer<typeof PublicVendorResponseSchema>;

/**
 * One approved reviewer update as a visitor reads it (AECI-1613,
 * `STAGE_1_SPEC.md` §4.7a). `PublicReview.updates` is an array of these.
 *
 * The reviewer added it after the review was published. The original review
 * stays as it was, and the update shows under it with its own date. Both
 * ratings are set when the update re-rated the product and both are `null`
 * when it did not (a D1 CHECK keeps them together). Ordered `published_at ASC,
 * id ASC`. No reviewer data and no moderation field.
 *
 * It lives here for the same reason as {@link PublicVendorResponseSchema}:
 * `PublicReviewSchema` needs it and `review-updates.ts` imports this module.
 */
export const PublicReviewUpdateSchema = z.object({
  /** Plain text, line breaks kept. Never parsed as Markdown or HTML. */
  body: z.string(),
  rating_overall: z.number().int().min(1).max(5).nullable(),
  rating_onboarding: z.number().int().min(1).max(5).nullable(),
  published_at: z.string().datetime(),
});
export type PublicReviewUpdate = z.infer<typeof PublicReviewUpdateSchema>;

/**
 * Public read contract for approved reviews (AECI-199 / Phase 5.8): the item
 * shape for `GET /api/products/:slug/reviews` and the `ProductDetail.reviews`
 * SSR embed. Source of truth is `docs/API_CONTRACTS.md` §6.6 /
 * `STAGE_1_PHASE_5_SPEC.md` §5.4.
 *
 * No PII: `reviewer_id`, reviewer email, `status`, `toxicity_score`, moderation
 * columns, and `updated_at` are deliberately ABSENT — only approved, public
 * fields cross the wire. The endpoint returns approved reviews only, paginated,
 * newest-first.
 *
 * `vendor_responses` (AECI-1178, §11c.14): the review's published vendor replies,
 * one per owning vendor at most, in public order. `[]` when there is none.
 * `.default([])` covers deploy skew, so a web build that reads the wire without
 * parsing must still treat `undefined` as empty. Both public paths fill it
 * through one API helper (`withPublishedVendorResponses`), so they cannot drift.
 *
 * `updates` (AECI-1613): the reviewer's approved updates, oldest first. `[]`
 * when there is none, with the same `.default([])` deploy-skew rule. The
 * review's own fields never change when an update is added: `rating_overall`
 * and `rating_onboarding` here are the ratings the review was published with.
 */
export const PublicReviewSchema = z.object({
  id: z.string().uuid(),
  rating_overall: z.number().int().min(1).max(5),
  rating_onboarding: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  role_at_company: z.string().nullable(),
  years_using: z.number().int().nullable(),
  would_recommend: z.enum(['yes', 'no', 'maybe']).nullable(),
  created_at: z.string().datetime(),
  vendor_responses: z.array(PublicVendorResponseSchema).default([]),
  updates: z.array(PublicReviewUpdateSchema).default([]),
});
export type PublicReview = z.infer<typeof PublicReviewSchema>;

/**
 * Query params for `GET /api/products/:slug/reviews` — page-based pagination
 * only. Order is fixed newest-first server-side (§5.4), so there is no `sort`
 * param. New work uses `PageQuerySchema` (page/perPage), not the older
 * `PaginationQuerySchema` the doc text still references (API_CONTRACTS §0 note).
 */
export const ProductReviewsQuerySchema = PageQuerySchema;
export type ProductReviewsQuery = z.infer<typeof ProductReviewsQuerySchema>;

/** Paginated envelope for `GET /api/products/:slug/reviews`. Plain
 *  `PaginatedResponse<PublicReview>` — the ratings summary lives only on
 *  `ProductDetail`, not on this list (§5.4 / §5.5). */
export const ProductReviewsResponseSchema = paginatedResponseSchema(PublicReviewSchema);
export type ProductReviewsResponse = z.infer<typeof ProductReviewsResponseSchema>;

/**
 * Admin moderation contract (AECI-204 / Phase 5.13): the query, item, and write
 * shapes for the two admin endpoints
 *
 *   GET   /api/admin/reviews     — the moderation queue (any status)
 *   PATCH /api/admin/reviews/:id — approve / reject a pending review, or remove
 *                                  an approved one (AECI-1643)
 *
 * Source of truth is `docs/API_CONTRACTS.md` §6.10 and `STAGE_1_PHASE_5_SPEC.md`
 * §7.2 / §22.1. Both endpoints are admin-only (`requireAdmin()`); the item shape
 * carries fields the public `PublicReview` contract deliberately hides —
 * `status`, the `toxicity_score` moderation triage signal, the moderation
 * columns, and the author's `reviewer_email`.
 *
 * Contract note (deviates from `API_CONTRACTS.md` §6.10 as written):
 * `reviewer_email` is `string | null`, NOT `string`. A review whose author has
 * deleted their account is anonymized (`reviewer_id` → NULL via the `SetNull`
 * FK), so there is no email to surface; the field is also null if the
 * `auth.users` lookup fails (the queue degrades rather than 500-ing).
 */

/** Moderation queue filter (`API_CONTRACTS.md` §6.10). `PageQuerySchema`
 *  (page/perPage), not the doc's stale `PaginationQuerySchema` — matches the
 *  rest of Phase 5 (`product-reviews`). `queue_age` is oldest-first (work the
 *  backlog), `created_at` is newest-first. */
export const ListPendingReviewsQuerySchema = PageQuerySchema.extend({
  status: ReviewStatusSchema.default('pending'),
  sort: z.enum(['queue_age', 'created_at']).default('queue_age'),
  /** AECI-1949: one person's reviews (`reviews.reviewer_id`). The name matches
   *  `/api/admin/dmca?account_id=`. */
  account_id: z.string().uuid().optional(),
});
export type ListPendingReviewsQuery = z.infer<typeof ListPendingReviewsQuerySchema>;

/** Admin-only review item (`API_CONTRACTS.md` §6.10). A superset of
 *  `PublicReview`: adds the hydrated `product` ref, the moderation columns
 *  (`status`, `rejection_reason`, `moderated_at`, `removed_at`,
 *  `removal_reason`), and the admin-only
 *  `toxicity_score` + `reviewer_email` + `reviewer_firm`. The free-text
 *  `reviewer_firm` (AECI-284) is admin-only moderation context — it is NOT on
 *  the public `PublicReview` contract. */
export const AdminReviewSchema = z.object({
  id: z.string().uuid(),
  product: LinkRefSchema,
  /** AECI-1949: the author's profile id, for the link to `/admin/users/:id`. `null`
   *  once the account is erased. Optional for deploy skew. */
  reviewer_id: z.string().uuid().nullable().optional(),
  /** AECI-2232: the author is banned, so approve answers `409 AUTHOR_BANNED`.
   *  Optional for deploy skew. */
  author_banned: z.boolean().optional(),
  reviewer_email: z.string().nullable(),
  reviewer_firm: z.string().nullable(),
  rating_overall: z.number().int().min(1).max(5),
  rating_onboarding: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  role_at_company: z.string().nullable(),
  years_using: z.number().int().nullable(),
  would_recommend: z.enum(['yes', 'no', 'maybe']).nullable(),
  locale: z.string(),
  status: ReviewStatusSchema,
  toxicity_score: z.number().nullable(),
  rejection_reason: z.string().nullable(),
  moderated_at: z.string().datetime().nullable(),
  /** Set only on a `removed` review (AECI-1643). Optional for deploy skew. */
  removed_at: z.string().datetime().nullable().optional(),
  removal_reason: z.string().nullable().optional(),
  /** Set only on a `withdrawn` review (AECI-2339). Optional for deploy skew. The
   *  note is the operator's own record of the request, never shown to the reviewer. */
  withdrawn_at: z.string().datetime().nullable().optional(),
  withdrawal_note: z.string().nullable().optional(),
  created_at: z.string().datetime(),
});
export type AdminReview = z.infer<typeof AdminReviewSchema>;

/** Paginated envelope for `GET /api/admin/reviews`. */
export const ListPendingReviewsResponseSchema = paginatedResponseSchema(AdminReviewSchema);
export type ListPendingReviewsResponse = z.infer<typeof ListPendingReviewsResponseSchema>;

/**
 * AECI-2339: the `rejection_reason` stored on each pending update and pending vendor
 * reply that a withdrawal closes, in the withdrawal's own batch. Neither can ever
 * show once its review is withdrawn. The vendor's portal notice shows it, so it
 * names no person. Stored data, not UI copy.
 */
export const WITHDRAWN_REVIEW_REJECTION_REASON =
  'Declined because the reviewer withdrew the review it belongs to.';

/** The longest reason an admin may give on a reject, a remove or a withdraw. */
export const REVIEW_REASON_MAX = 500;

/**
 * Body for `PATCH /api/admin/reviews/:id`. `rejection_reason` is the REASON for
 * both `reject` and `remove`: optional at the field level (approve never sends
 * one) but REQUIRED, non-empty, on those two actions. The cross-field refine
 * surfaces as the canonical `VALIDATION_FAILED` envelope keyed to
 * `rejection_reason`. The wire name stays for both, to avoid a deploy-skew
 * rename. On `remove` the handler writes it to `reviews.removal_reason`
 * (AECI-1643). On `withdraw` it is the operator's note of the reviewer's request,
 * written to `reviews.withdrawal_note` and never shown to the reviewer (AECI-2339).
 * The from-states each action accepts are in {@link REVIEW_DECISIONS}.
 */
export const ModerateReviewSchema = z
  .object({
    action: z.enum(['approve', 'reject', 'remove', 'withdraw']),
    rejection_reason: z.string().max(REVIEW_REASON_MAX).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'approve') return;
    if ((value.rejection_reason ?? '').trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rejection_reason'],
        message:
          value.action === 'reject'
            ? 'rejection_reason is required when rejecting a review'
            : value.action === 'withdraw'
              ? 'rejection_reason is required when withdrawing a review'
              : 'rejection_reason is required when removing a review',
      });
    }
  });
export type ModerateReviewInput = z.infer<typeof ModerateReviewSchema>;
export type ReviewDecision = ModerateReviewInput['action'];

/**
 * The admin half of the review state machine, as data (AECI-1643), shaped like
 * `REVIEW_UPDATE_DECISIONS`. Each action lists the states it accepts: one for
 * approve, reject and remove, two for withdraw (AECI-2339: a reviewer may withdraw
 * a review that is published or still in moderation). A review in any other state
 * is `422 INVALID_STATE_TRANSITION`; a review that leaves its read state
 * between the read and the write is `409 REVIEW_ALREADY_MODERATED`. `purges` says
 * whether the public page can change, so whether the product's counts are
 * recomputed and `product:{slug}` purged after commit. A withdraw purges only when
 * the review was `approved`. The admin queue reads `from` to decide
 * which buttons a card carries, so the screen and the API cannot disagree.
 */
export const REVIEW_DECISIONS = {
  approve: { from: ['pending'], to: 'approved', purges: true },
  reject: { from: ['pending'], to: 'rejected', purges: false },
  remove: { from: ['approved'], to: 'removed', purges: true },
  withdraw: { from: ['pending', 'approved'], to: 'withdrawn', purges: true },
} as const satisfies Record<
  ReviewDecision,
  { from: readonly ReviewStatus[]; to: ReviewStatus; purges: boolean }
>;

/** Does `action` accept a review in `status`? */
export function reviewDecisionAccepts(action: ReviewDecision, status: ReviewStatus): boolean {
  return (REVIEW_DECISIONS[action].from as readonly ReviewStatus[]).includes(status);
}

/** The actions an admin may take on a review in `status`. Empty for `rejected`,
 *  `removed` and `withdrawn`, which are final. */
export function reviewDecisionsFor(status: ReviewStatus): readonly ReviewDecision[] {
  return (Object.keys(REVIEW_DECISIONS) as ReviewDecision[]).filter((d) =>
    reviewDecisionAccepts(d, status),
  );
}

/**
 * Advisory "consider a ban" prompt (AECI-218 / Phase 6.11 — Spec §9 / §22.3). The
 * moderate-review response carries this **only** when a *reject* pushes the
 * reviewer's total rejected-review count to **3 or more** (and the review was not
 * anonymized — `reviewer_id` is known). It is informational: the admin decides
 * whether to ban via `PATCH /api/admin/reviewers/:id`. `reviewer_id` is the ban
 * target (= the profile id); `reviewer_email` is the same admin-only lookup the
 * queue uses (null on failure).
 */
export const RepeatOffenderPromptSchema = z.object({
  reviewer_id: z.string().uuid(),
  reviewer_email: z.string().nullable(),
  rejected_count: z.number().int(),
});
export type RepeatOffenderPrompt = z.infer<typeof RepeatOffenderPromptSchema>;

/**
 * `PATCH /api/admin/reviews/:id` response envelope. The moderated `review` plus an
 * optional `repeat_offender` prompt (AECI-218): non-null only on the reject that
 * makes the reviewer's rejected count ≥ 3; always null on approve / 1st–2nd
 * rejection / anonymized reviews. Wrapping (rather than returning a bare
 * `AdminReview`) lets the prompt ride back with the action — faithful to "when the
 * reviewer's 3rd review is rejected, surface a prompt".
 */
export const ModerateReviewResponseSchema = z.object({
  review: AdminReviewSchema,
  repeat_offender: RepeatOffenderPromptSchema.nullable(),
});
export type ModerateReviewResponse = z.infer<typeof ModerateReviewResponseSchema>;

/**
 * Rejected-review count at which a reviewer is flagged as a repeat offender.
 *
 * Shared because two surfaces now render the same judgement about the same
 * person: the moderation queue raises its ban prompt after a reject (AECI-218,
 * `computeRepeatOffenderPrompt` in `routes/admin-reviews.ts`), and
 * `GET /api/admin/users/:id` ships `repeat_offender` on the profile (AECI-692).
 * A private copy in each would let them disagree — one screen calling someone a
 * repeat offender while the other does not is the kind of drift an operator
 * reports as a bug in whichever screen they trust less.
 *
 * Counts `status = 'rejected'` over all time, with no window: the signal is
 * "this account keeps submitting rejectable reviews", not a rate.
 */
export const REPEAT_OFFENDER_THRESHOLD = 3;
