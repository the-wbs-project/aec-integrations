-- AECI-1660, phase two of AECI-533: drop the 16 review-app curation columns that `0111`
-- stopped declaring. Written by hand into a `drizzle-kit generate --custom` file. `0111`
-- already moved the snapshot, so drizzle-kit has nothing left to generate here.
--
-- Safe to apply only once the `0111` Worker is live on the tier. That Worker no longer
-- names any of these columns in a SELECT or INSERT (`docs/migrations.md` §3.2). It was
-- live on staging, demo and production well before 2026-12-15 (production SHA
-- `0a9cfd4e`, deployed 2026-12-13, contains it).
--
-- Sixteen plain DROP COLUMNs, NOT a recreate. None of these columns has an index, FK,
-- CHECK, UNIQUE, view or trigger, so SQLite rewrites each row in place and runs no
-- DROP TABLE. No ON DELETE action fires on any child of `products` or `vendors`
-- (`docs/migrations.md` §3.3a). `research_status`, `priority_tier` and
-- `google_trends_index` stay: each carries a CHECK or an index, so dropping one would
-- force the cascading `products` recreate.
--
-- Data: review-app bookkeeping, not product or vendor facts. The review app keeps its
-- own copy. Chris approved the drop on AECI-533 on 2026-11-09 (§3.3).
-- `src/test/migration-0156.spec.ts` is the tripwire.
ALTER TABLE `products` DROP COLUMN `tool_integration_check_notes`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `research_notes`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `priority_score`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `score_computed_at`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `search_volume_monthly`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `search_checked_at`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `reddit_mentions_24mo`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `reddit_checked_at`;--> statement-breakpoint
ALTER TABLE `products` DROP COLUMN `admin_notes`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `source_url`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `admin_notes`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `vqs_credibility`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `vqs_momentum`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `vqs_fit`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `vqs_total`;--> statement-breakpoint
ALTER TABLE `vendors` DROP COLUMN `vqs_computed_at`;
