CREATE TABLE `claim_offers` (
	`id` text PRIMARY KEY NOT NULL,
	`vendor_id` text NOT NULL,
	`email` text NOT NULL,
	`token_hash` text NOT NULL,
	`mode` text NOT NULL,
	`label` text,
	`basis` text NOT NULL,
	`opt_out_override_note` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`opened_at` text,
	`started_at` text,
	`signed_in_at` text,
	`claimed_at` text,
	`claim_request_id` text,
	`cancelled_at` text,
	`cancelled_by` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `claim_offers_token_hash_key` ON `claim_offers` (`token_hash`);--> statement-breakpoint
CREATE INDEX `claim_offers_vendor_email_idx` ON `claim_offers` (`vendor_id`,`email`);--> statement-breakpoint
CREATE INDEX `claim_offers_email_idx` ON `claim_offers` (`email`);--> statement-breakpoint
CREATE TABLE `email_opt_outs` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`source` text NOT NULL,
	`note` text NOT NULL,
	`claim_offer_id` text,
	`created_by` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_opt_outs_email_key` ON `email_opt_outs` (`email`);--> statement-breakpoint
ALTER TABLE `vendor_requests` ADD `claim_offer_id` text;