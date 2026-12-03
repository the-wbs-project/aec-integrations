-- AECI-2339 — an operator can withdraw a review at its reviewer's request (ruling 83):
-- `reviews.status` gains `withdrawn`, and the table gains `withdrawn_at` and
-- `withdrawal_note`.
--
-- `withdrawn` is NOT `archived`, which §17 reserves for reviews of a later-rejected
-- product and which `reviews_unique_per_user_product` ignores. The unique index is
-- unchanged, so a withdrawn review keeps blocking a re-post, as a removed one does
-- (`STAGE_1_SPEC.md` §22.4, ruling 83 point 5).
--
-- Widening a CHECK on SQLite is a full table recreate (`docs/migrations.md` §3.3a).
-- This is the second recreate of `reviews`. It follows `0109_curvy_richard_fisk.sql`
-- statement for statement.
--
-- ╔════════════════════════════════════════════════════════════════════════════════╗
-- ║ STATEMENT ORDER IS A DATA-LOSS CONTROL. DO NOT REORDER. DO NOT REGENERATE.      ║
-- ╚════════════════════════════════════════════════════════════════════════════════╝
--
-- HAND-ASSEMBLED from drizzle-kit output, on the `0109` recipe. FOUR edits, all mandatory:
--
--   1. THE PRAGMA. drizzle-kit emits `PRAGMA foreign_keys=OFF` / `=ON`. D1 supports only
--      `PRAGMA defer_foreign_keys = true`. The trailing `=ON` is DELETED. §3.3a rule 1.
--
--   2. THE CASCADE. `reviews` has TWO cascade children, `review_responses.review_id` and
--      `review_updates.review_id`, both `ON DELETE CASCADE`. `DROP TABLE` fires them and
--      `defer_foreign_keys` does not stop it. So all three tables are parked in
--      `CREATE TABLE … AS SELECT` carry copies, both children are emptied EXPLICITLY so
--      the drop's cascade reaches nothing, and all three are restored. `d1.spec.ts` pins
--      the two-child list at HEAD.
--
--   3. `verified_work_email` IS KEPT, as in `0109`. The live table still has it; its
--      phase-two drop is AECI-1533's own change.
--
--   4. AN EXPLICIT COLUMN LIST ON EVERY COPY. The generated `INSERT … SELECT` read
--      `withdrawn_at` and `withdrawal_note` from the OLD table, which has neither. The
--      restore writes both as literal NULLs: no existing review is withdrawn.
--
-- `src/test/migration-0146.spec.ts` guards this by CONSERVATION on seeded data.
PRAGMA defer_foreign_keys = true;--> statement-breakpoint
-- ── 1-3. Carry the parent and both cascade children out of harm's way ──────────
CREATE TABLE `__carry_reviews` AS SELECT * FROM `reviews`;--> statement-breakpoint
CREATE TABLE `__carry_review_responses` AS SELECT * FROM `review_responses`;--> statement-breakpoint
CREATE TABLE `__carry_review_updates` AS SELECT * FROM `review_updates`;--> statement-breakpoint
-- ── 4-5. Empty both children EXPLICITLY ───────────────────────────────────────
DELETE FROM `review_responses`;--> statement-breakpoint
DELETE FROM `review_updates`;--> statement-breakpoint
-- ── 6. Drop and recreate `reviews` with the widened CHECK and two new columns ──
DROP TABLE `reviews`;--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`reviewer_id` text,
	`anonymized_at` text,
	`rating_overall` integer NOT NULL,
	`rating_onboarding` integer NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`role_at_company` text,
	`years_using` integer,
	`would_recommend` text,
	`reviewer_firm` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`rejection_reason` text,
	`moderated_at` text,
	`moderated_by` text,
	`toxicity_score` integer,
	`removed_at` text,
	`removal_reason` text,
	`withdrawn_at` text,
	`withdrawal_note` text,
	`verified_work_email` integer DEFAULT false NOT NULL,
	`locale` text DEFAULT 'en-US' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reviewer_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`moderated_by`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reviews_rating_overall_check" CHECK("rating_overall" BETWEEN 1 AND 5),
	CONSTRAINT "reviews_rating_onboarding_check" CHECK("rating_onboarding" BETWEEN 1 AND 5),
	CONSTRAINT "reviews_role_at_company_check" CHECK("role_at_company" IN ('practitioner', 'manager', 'IT', 'exec', 'other')),
	CONSTRAINT "reviews_would_recommend_check" CHECK("would_recommend" IN ('yes', 'no', 'maybe')),
	CONSTRAINT "reviews_status_check" CHECK("status" IN ('pending', 'approved', 'rejected', 'archived', 'removed', 'withdrawn'))
);--> statement-breakpoint
-- ── 7. Recreate the indexes ───────────────────────────────────────────────────
-- The unique index still ignores only `archived`, so `withdrawn` blocks a re-post.
CREATE INDEX `reviews_product_status_idx` ON `reviews` (`product_id`,`status`);--> statement-breakpoint
CREATE INDEX `reviews_status_created_idx` ON `reviews` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `reviews_reviewer_idx` ON `reviews` (`reviewer_id`) WHERE "reviewer_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_unique_per_user_product` ON `reviews` (`product_id`,`reviewer_id`) WHERE "reviewer_id" IS NOT NULL AND "status" <> 'archived';--> statement-breakpoint
-- ── 8. Restore the reviews ────────────────────────────────────────────────────
-- Explicit column list. The two new columns are literal NULLs: the carry predates them.
INSERT INTO `reviews` ("id", "product_id", "reviewer_id", "anonymized_at", "rating_overall", "rating_onboarding", "title", "body", "role_at_company", "years_using", "would_recommend", "reviewer_firm", "status", "rejection_reason", "moderated_at", "moderated_by", "toxicity_score", "removed_at", "removal_reason", "withdrawn_at", "withdrawal_note", "verified_work_email", "locale", "created_at", "updated_at")
  SELECT "id", "product_id", "reviewer_id", "anonymized_at", "rating_overall", "rating_onboarding", "title", "body", "role_at_company", "years_using", "would_recommend", "reviewer_firm", "status", "rejection_reason", "moderated_at", "moderated_by", "toxicity_score", "removed_at", "removal_reason", NULL, NULL, "verified_work_email", "locale", "created_at", "updated_at"
    FROM `__carry_reviews`;--> statement-breakpoint
-- ── 9. Restore both children ──────────────────────────────────────────────────
INSERT INTO `review_responses` ("id", "review_id", "vendor_id", "author_profile_id", "body", "status", "rejection_reason", "moderated_by", "moderated_at", "published_at", "created_at", "updated_at")
  SELECT "id", "review_id", "vendor_id", "author_profile_id", "body", "status", "rejection_reason", "moderated_by", "moderated_at", "published_at", "created_at", "updated_at"
    FROM `__carry_review_responses`;--> statement-breakpoint
INSERT INTO `review_updates` ("id", "review_id", "body", "rating_overall", "rating_onboarding", "status", "rejection_reason", "moderated_by", "moderated_at", "published_at", "toxicity_score", "created_at", "updated_at")
  SELECT "id", "review_id", "body", "rating_overall", "rating_onboarding", "status", "rejection_reason", "moderated_by", "moderated_at", "published_at", "toxicity_score", "created_at", "updated_at"
    FROM `__carry_review_updates`;--> statement-breakpoint
-- ── 10. Drop the carry tables ─────────────────────────────────────────────────
DROP TABLE `__carry_reviews`;--> statement-breakpoint
DROP TABLE `__carry_review_responses`;--> statement-breakpoint
DROP TABLE `__carry_review_updates`;
