CREATE TABLE `stack_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`label` text NOT NULL,
	`position` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `stack_groups_profile_idx` ON `stack_groups` (`profile_id`,`position`);--> statement-breakpoint
CREATE TABLE `stack_items` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`product_id` text NOT NULL,
	`group_id` text,
	`added_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `stack_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_items_profile_product_group_uq` ON `stack_items` (`profile_id`,`product_id`,`group_id`) WHERE "group_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `stack_items_profile_product_nogroup_uq` ON `stack_items` (`profile_id`,`product_id`) WHERE "group_id" IS NULL;--> statement-breakpoint
CREATE INDEX `stack_items_group_idx` ON `stack_items` (`group_id`) WHERE "group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `stack_items_product_idx` ON `stack_items` (`product_id`);--> statement-breakpoint
ALTER TABLE `profiles` ADD `stack_excluded_from_totals` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `profiles` ADD `stack_notice_seen_at` text;