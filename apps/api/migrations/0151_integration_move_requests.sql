CREATE TABLE `integration_move_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`integration_id` text NOT NULL,
	`vendor_id` text NOT NULL,
	`profile_id` text,
	`from_product_id` text NOT NULL,
	`to_product_id` text NOT NULL,
	`reason_code` text NOT NULL,
	`note` text,
	`status` text DEFAULT 'open' NOT NULL,
	`decision_reason` text,
	`decided_by` text,
	`decided_at` text,
	`workflow_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`decided_by`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflow_instances`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integration_move_requests_open_key` ON `integration_move_requests` (`vendor_id`,`integration_id`) WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX `integration_move_requests_integration_idx` ON `integration_move_requests` (`integration_id`,`status`);--> statement-breakpoint
CREATE INDEX `integration_move_requests_vendor_created_idx` ON `integration_move_requests` (`vendor_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `integration_move_requests_status_created_idx` ON `integration_move_requests` (`status`,`created_at`);