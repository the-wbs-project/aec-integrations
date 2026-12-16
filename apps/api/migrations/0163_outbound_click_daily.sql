CREATE TABLE `outbound_click_daily` (
	`day` text NOT NULL,
	`source_entity_type` text NOT NULL,
	`source_key` text NOT NULL,
	`owner_key` text NOT NULL,
	`link_origin` text NOT NULL,
	`link_purpose` text NOT NULL,
	`product_id` text,
	`vendor_id` text,
	`pair_product_a_id` text,
	`pair_product_b_id` text,
	`owner_vendor_id` text,
	`clicks` integer NOT NULL,
	`pulled_at` text NOT NULL,
	PRIMARY KEY(`day`, `source_entity_type`, `source_key`, `owner_key`, `link_origin`, `link_purpose`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_a_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pair_product_b_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`owner_vendor_id`) REFERENCES `vendors`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `outbound_click_daily_product_idx` ON `outbound_click_daily` (`product_id`,`day`) WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `outbound_click_daily_vendor_idx` ON `outbound_click_daily` (`vendor_id`,`day`) WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `outbound_click_daily_pair_a_idx` ON `outbound_click_daily` (`pair_product_a_id`,`day`) WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `outbound_click_daily_pair_b_idx` ON `outbound_click_daily` (`pair_product_b_id`,`day`) WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `outbound_click_pulls` (
	`day` text PRIMARY KEY NOT NULL,
	`rows` integer NOT NULL,
	`clicks` integer NOT NULL,
	`unattributed` integer NOT NULL,
	`unresolved` integer DEFAULT 0 NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`pulled_at` text NOT NULL,
	`source` text NOT NULL
);
