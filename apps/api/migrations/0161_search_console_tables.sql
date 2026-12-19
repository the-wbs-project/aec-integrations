CREATE TABLE `search_console_daily` (
	`day` text NOT NULL,
	`engine` text NOT NULL,
	`host` text NOT NULL,
	`url` text NOT NULL,
	`period_days` integer,
	`product_id` text,
	`vendor_id` text,
	`pair_product_a_id` text,
	`pair_product_b_id` text,
	`impressions` integer NOT NULL,
	`clicks` integer NOT NULL,
	`ctr` real,
	`position` real,
	`fetched_at` text NOT NULL,
	PRIMARY KEY(`day`, `engine`, `host`, `url`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_a_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_b_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `search_console_daily_product_idx` ON `search_console_daily` (`product_id`,`day`) WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_daily_vendor_idx` ON `search_console_daily` (`vendor_id`,`day`) WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_daily_pair_a_idx` ON `search_console_daily` (`pair_product_a_id`,`day`) WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_daily_pair_b_idx` ON `search_console_daily` (`pair_product_b_id`,`day`) WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `search_console_pulls` (
	`engine` text NOT NULL,
	`host` text NOT NULL,
	`day` text NOT NULL,
	`rows` integer NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`fetched_at` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`engine`, `host`, `day`)
);
--> statement-breakpoint
CREATE TABLE `search_console_query_windows` (
	`engine` text NOT NULL,
	`host` text NOT NULL,
	`url` text NOT NULL,
	`window_end` text NOT NULL,
	`window_start` text NOT NULL,
	`distinct_queries` integer NOT NULL,
	`named_clicks` integer NOT NULL,
	`named_impressions` integer NOT NULL,
	`top_queries` text NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`product_id` text,
	`vendor_id` text,
	`pair_product_a_id` text,
	`pair_product_b_id` text,
	`fetched_at` text NOT NULL,
	PRIMARY KEY(`engine`, `host`, `url`, `window_end`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_a_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_b_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `search_console_query_windows_product_idx` ON `search_console_query_windows` (`product_id`,`window_end`) WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_query_windows_vendor_idx` ON `search_console_query_windows` (`vendor_id`,`window_end`) WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_query_windows_pair_a_idx` ON `search_console_query_windows` (`pair_product_a_id`,`window_end`) WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_query_windows_pair_b_idx` ON `search_console_query_windows` (`pair_product_b_id`,`window_end`) WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `search_console_url_status` (
	`engine` text NOT NULL,
	`url` text NOT NULL,
	`host` text NOT NULL,
	`verdict` text,
	`coverage_state` text,
	`last_crawled_at` text,
	`discovered_at` text,
	`canonical_url` text,
	`http_status` integer,
	`product_id` text,
	`vendor_id` text,
	`pair_product_a_id` text,
	`pair_product_b_id` text,
	`checked_at` text NOT NULL,
	PRIMARY KEY(`engine`, `url`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_a_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_b_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `search_console_url_status_product_idx` ON `search_console_url_status` (`product_id`) WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_url_status_vendor_idx` ON `search_console_url_status` (`vendor_id`) WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_url_status_pair_a_idx` ON `search_console_url_status` (`pair_product_a_id`) WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `search_console_url_status_pair_b_idx` ON `search_console_url_status` (`pair_product_b_id`) WHERE "pair_product_b_id" IS NOT NULL;