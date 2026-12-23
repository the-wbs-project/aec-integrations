CREATE TABLE `product_data_objects` (
	`product_id` text NOT NULL,
	`data_object_id` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`product_id`, `data_object_id`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`data_object_id`) REFERENCES `taxonomy_data_objects`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `product_data_objects_data_object_idx` ON `product_data_objects` (`data_object_id`);--> statement-breakpoint
ALTER TABLE `product_extensions` ADD `kind` text DEFAULT 'extension' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `product_extensions_module_key` ON `product_extensions` (`product_id`) WHERE "kind" = 'module';--> statement-breakpoint
ALTER TABLE `products` ADD `data_objects_source` text;--> statement-breakpoint
ALTER TABLE `products` ADD `data_objects_edited_at` text;