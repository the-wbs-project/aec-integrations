CREATE TABLE `vendor_logo_uploads` (
	`vendor_id` text NOT NULL,
	`path` text NOT NULL,
	PRIMARY KEY(`vendor_id`, `path`)
);
--> statement-breakpoint
ALTER TABLE `products` ADD `vendor_authored_hashes` text;