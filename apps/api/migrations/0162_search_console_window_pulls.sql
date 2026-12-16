CREATE TABLE `search_console_window_pulls` (
	`engine` text NOT NULL,
	`host` text NOT NULL,
	`window_end` text NOT NULL,
	`window_start` text NOT NULL,
	`rows` integer NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`fetched_at` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`engine`, `host`, `window_end`)
);
