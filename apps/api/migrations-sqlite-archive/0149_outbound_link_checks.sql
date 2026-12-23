CREATE TABLE `outbound_link_checks` (
	`url` text PRIMARY KEY NOT NULL,
	`last_outcome` text NOT NULL,
	`last_status` integer,
	`last_error` text,
	`dead_streak` integer DEFAULT 0 NOT NULL,
	`first_dead_at` text,
	`last_checked_at` text NOT NULL,
	`last_run_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outbound_link_checks_outcome_idx` ON `outbound_link_checks` (`last_outcome`,`dead_streak`);