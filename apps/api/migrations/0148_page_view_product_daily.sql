CREATE TABLE `page_view_product_daily` (
	`day` text NOT NULL,
	`product_id` text NOT NULL,
	`human` integer NOT NULL,
	`owner_visit` integer NOT NULL,
	`traffic_class` text NOT NULL,
	`views` integer NOT NULL,
	PRIMARY KEY(`day`, `product_id`, `human`, `owner_visit`, `traffic_class`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_view_product_daily_human_idx` ON `page_view_product_daily` (`human`,`day`);--> statement-breakpoint
CREATE INDEX `page_view_product_daily_class_idx` ON `page_view_product_daily` (`traffic_class`,`day`);--> statement-breakpoint
CREATE TABLE `page_view_product_daily_builds` (
	`day` text PRIMARY KEY NOT NULL,
	`classifier_version` text NOT NULL,
	`built_at` text NOT NULL
);
