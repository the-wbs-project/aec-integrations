CREATE TABLE `google_inspection_usage` (
	`hour` text NOT NULL,
	`lane` text NOT NULL,
	`requests` integer NOT NULL,
	PRIMARY KEY(`hour`, `lane`)
);
--> statement-breakpoint
ALTER TABLE `search_console_url_status` ADD `last_failed_at` text;