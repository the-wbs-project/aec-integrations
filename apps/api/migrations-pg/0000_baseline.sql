CREATE TABLE "acceptance_chain_exports" (
	"seq" integer PRIMARY KEY NOT NULL,
	"day" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"prev_sha256" text,
	"state_sha256" text NOT NULL,
	"entries" integer NOT NULL,
	"tsa_status" text NOT NULL,
	"tsa_key" text,
	"exported_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "acceptance_chain_rows" (
	"table_name" text NOT NULL,
	"row_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"seq" integer NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "acceptance_chain_rows_table_name_row_id_pk" PRIMARY KEY("table_name","row_id")
);
--> statement-breakpoint
CREATE TABLE "agreement_acceptances" (
	"id" text PRIMARY KEY NOT NULL,
	"document" text NOT NULL,
	"version" text NOT NULL,
	"source" text NOT NULL,
	"email" text NOT NULL,
	"profile_id" text,
	"vendor_id" text,
	"billing_account_id" text,
	"vendor_request_id" text,
	"listing_request_id" text,
	"stripe_checkout_session_id" text,
	"accepted_at" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"signer_name" text,
	"signer_title" text,
	"company_legal_name" text,
	"license_grant_id" text,
	"grant_ends_at" text,
	"method" text,
	"text_sha256" text,
	"seat_role" text,
	"deal_reference" text,
	"deal_signed_at" text,
	"checkbox_label_sha256" text,
	"checkbox_default_unticked" boolean,
	"checkbox_label" text,
	"listing_accuracy_version" text,
	"review_guidelines_version" text,
	"plans_page_version" text,
	"plans_page_sha256" text,
	"evidence_removed_at" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "asn_registry" (
	"asn" bigint PRIMARY KEY NOT NULL,
	"info_type" text,
	"as_name" text,
	"source" text NOT NULL,
	"fetched_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attestations" (
	"id" text PRIMARY KEY NOT NULL,
	"claim_id" text NOT NULL,
	"source" text NOT NULL,
	"asserted" boolean DEFAULT true NOT NULL,
	"introduced_at" text,
	"deprecated_at" text,
	"introduced_version_id" text,
	"deprecated_version_id" text,
	"retracted_at" text,
	"attested_by_vendor_id" text,
	"note" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "attestations_source_check" CHECK ("source" IN ('aeci', 'vendor_a', 'vendor_b'))
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text,
	"actor_type" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"before_state" jsonb,
	"after_state" jsonb,
	"metadata" jsonb,
	"vendor_id" text,
	"product_id" text,
	"vendor_tier" text,
	"vendor_entitlement_status" text,
	"product_tier" text,
	"product_entitlement_status" text,
	"created_at" text NOT NULL,
	CONSTRAINT "audit_log_actor_type_check" CHECK ("actor_type" IN ('user', 'admin', 'system', 'workflow'))
);
--> statement-breakpoint
CREATE TABLE "billing_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"name" text NOT NULL,
	"billing_email" text,
	"stripe_customer_id" text,
	"created_by" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_aeci_corrections" (
	"id" text PRIMARY KEY NOT NULL,
	"claim_id" text NOT NULL,
	"replacement_claim_id" text,
	"reason" text NOT NULL,
	"internal_note" text,
	"source_url" text NOT NULL,
	"created_by" text,
	"retracted_at" text,
	"retracted_by" text,
	"retracted_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_offers" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"mode" text NOT NULL,
	"label" text,
	"basis" text NOT NULL,
	"opt_out_override_note" text,
	"created_by" text,
	"created_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"opened_at" text,
	"started_at" text,
	"signed_in_at" text,
	"claimed_at" text,
	"claim_request_id" text,
	"cancelled_at" text,
	"cancelled_by" text
);
--> statement-breakpoint
CREATE TABLE "claim_owner_answers" (
	"id" text PRIMARY KEY NOT NULL,
	"claim_id" text NOT NULL,
	"vendor_id" text,
	"asserted" boolean NOT NULL,
	"retracted_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_thread_acknowledgments" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"other_vendor_id" text NOT NULL,
	"profile_id" text,
	"text_version" text NOT NULL,
	"acknowledged_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_thread_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"author_profile_id" text,
	"author_vendor_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" text NOT NULL,
	"deleted_at" text
);
--> statement-breakpoint
CREATE TABLE "claim_thread_reads" (
	"thread_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"read_at" text NOT NULL,
	CONSTRAINT "claim_thread_reads_thread_id_profile_id_pk" PRIMARY KEY("thread_id","profile_id")
);
--> statement-breakpoint
CREATE TABLE "claim_threads" (
	"id" text PRIMARY KEY NOT NULL,
	"claim_id" text,
	"vendor_a_id" text NOT NULL,
	"vendor_b_id" text NOT NULL,
	"anchor_snapshot" jsonb,
	"closed_at" text,
	"closed_reason" text,
	"help_requested_at" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"id" text PRIMARY KEY NOT NULL,
	"integration_id" text,
	"connector_evidenced_pair_id" text,
	"connector_pair_id" text,
	"data_object_id" text NOT NULL,
	"direction" text NOT NULL,
	"origin" text DEFAULT 'aeci' NOT NULL,
	"created_by_vendor_id" text,
	"anchor_id" text GENERATED ALWAYS AS (coalesce("integration_id", "connector_evidenced_pair_id", "connector_pair_id")) STORED,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "claims_direction_check" CHECK ("direction" IN ('a_to_b', 'b_to_a', 'both')),
	CONSTRAINT "claims_origin_check" CHECK ("origin" IN ('aeci', 'vendor')),
	CONSTRAINT "claims_anchor_check" CHECK (num_nonnulls("integration_id", "connector_evidenced_pair_id", "connector_pair_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "connector_catalog_surfaces" (
	"id" text PRIMARY KEY NOT NULL,
	"catalog_id" text NOT NULL,
	"surface_role" text NOT NULL,
	"index_kind" text,
	"index_url" text,
	"last_ingested_at" text,
	"notes" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connector_catalogs" (
	"id" text PRIMARY KEY NOT NULL,
	"connector_product_id" text NOT NULL,
	"connector_authorship" text,
	"managed_by" text DEFAULT 'review' NOT NULL,
	"notes" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "connector_catalogs_authorship_check" CHECK ("connector_authorship" IN ('platform', 'partner', 'mixed')),
	CONSTRAINT "connector_catalogs_managed_by_check" CHECK ("managed_by" IN ('review', 'vendor'))
);
--> statement-breakpoint
CREATE TABLE "connector_evidenced_pairs" (
	"id" text PRIMARY KEY NOT NULL,
	"connector_product_id" text NOT NULL,
	"product_a_id" text NOT NULL,
	"product_b_id" text NOT NULL,
	"name" text,
	"built_by_vendor_id" text,
	"mechanism_name" text,
	"direction" text,
	"description" text,
	"website" text,
	"listing_url" text,
	"docs_url" text,
	"mechanism_url" text,
	"pricing_model" text,
	"maturity" text,
	"notes" text,
	"pricing_url" text,
	"vendor_edited_at" text,
	"last_reviewed_at" text,
	"maintained_by" text DEFAULT 'aeci' NOT NULL,
	"claimed_at" text,
	"origin" text DEFAULT 'aeci' NOT NULL,
	"retired_at" text,
	"retired_by" text,
	"vetoed_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "connector_evidenced_pairs_maintained_by_check" CHECK ("maintained_by" IN ('aeci', 'vendor')),
	CONSTRAINT "connector_evidenced_pairs_canonical_order" CHECK ("product_a_id" < "product_b_id"),
	CONSTRAINT "connector_evidenced_pairs_distinct_connector" CHECK ("connector_product_id" <> "product_a_id" AND "connector_product_id" <> "product_b_id"),
	CONSTRAINT "connector_evidenced_pairs_direction_check" CHECK ("direction" IN ('a_to_b', 'b_to_a', 'both'))
);
--> statement-breakpoint
CREATE TABLE "connector_pairs" (
	"id" text PRIMARY KEY NOT NULL,
	"catalog_id" text NOT NULL,
	"stub_a_id" text NOT NULL,
	"stub_b_id" text NOT NULL,
	"url_a_to_b" text,
	"url_b_to_a" text,
	"surface" text DEFAULT 'unknown' NOT NULL,
	"classified_at" text,
	"first_seen_at" text NOT NULL,
	"last_seen_at" text NOT NULL,
	"removed_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "connector_pairs_canonical_order" CHECK ("stub_a_id" < "stub_b_id"),
	CONSTRAINT "connector_pairs_surface_check" CHECK ("surface" IN ('curated', 'generated', 'derived', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "connector_stub_mappings" (
	"id" text PRIMARY KEY NOT NULL,
	"stub_id" text NOT NULL,
	"catalog_id" text NOT NULL,
	"product_id" text,
	"status" text NOT NULL,
	"confidence" text,
	"evidence_url" text,
	"decided_by" text,
	"decided_at" text,
	"checked_at" text,
	"notes" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "connector_stub_mappings_status_check" CHECK ("status" IN ('mapped', 'ruled_out', 'out_of_scope', 'no_record', 'ambiguous_parked')),
	CONSTRAINT "connector_stub_mappings_confidence_check" CHECK ("confidence" IN ('low', 'medium', 'high'))
);
--> statement-breakpoint
CREATE TABLE "connector_stubs" (
	"id" text PRIMARY KEY NOT NULL,
	"catalog_id" text NOT NULL,
	"slug" text NOT NULL,
	"label" text,
	"url" text,
	"direction_role" text,
	"action_count" integer,
	"actions" jsonb,
	"actions_hash" text,
	"actions_fetched_at" text,
	"previous_labels" jsonb,
	"meta" jsonb,
	"first_seen_at" text NOT NULL,
	"last_seen_at" text NOT NULL,
	"removed_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dmca_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"notice_id" text,
	"received_at" text NOT NULL,
	"submitter_name" text,
	"submitter_contact" text,
	"content_identified" text,
	"work_claimed" text,
	"account_id" text,
	"vendor_id" text,
	"action" text DEFAULT 'pending' NOT NULL,
	"action_at" text,
	"forwarded_at" text,
	"court_action_at" text,
	"restore_outcome" text,
	"restore_outcome_at" text,
	"closed_at" text,
	"notes" text,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_opt_outs" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"source" text NOT NULL,
	"note" text NOT NULL,
	"claim_offer_id" text,
	"created_by" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "feedback_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"features" text,
	"tools" text,
	"email" text,
	"subscribed" boolean DEFAULT false NOT NULL,
	"country" text,
	"city" text,
	"region" text,
	"timezone" text,
	"referrer" text,
	"found_via" text,
	"found_via_detail" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "field_hides" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"field" text NOT NULL,
	"reason" text NOT NULL,
	"internal_note" text,
	"source_url" text NOT NULL,
	"received_at" text NOT NULL,
	"vendor_id" text,
	"set_by" text,
	"set_at" text NOT NULL,
	"cleared_by" text,
	"cleared_at" text,
	"clear_kind" text,
	"clear_reason" text,
	"hidden_value" text
);
--> statement-breakpoint
CREATE TABLE "field_overrides" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"field" text NOT NULL,
	"value" jsonb,
	"reason" text NOT NULL,
	"internal_note" text,
	"source_url" text,
	"vendor_id" text,
	"set_by" text,
	"set_at" text NOT NULL,
	"lifted_by" text,
	"lifted_at" text,
	"lift_reason" text
);
--> statement-breakpoint
CREATE TABLE "gsc_recrawl_queue" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "gsc_recrawl_queue_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"url" text NOT NULL,
	"priority" integer NOT NULL,
	"reason" text NOT NULL,
	"source" text NOT NULL,
	"queued_at" text NOT NULL,
	"last_changed_at" text,
	"inspected_at" text,
	"last_crawl_at" text,
	"coverage_state" text,
	"inspect_reason" text
);
--> statement-breakpoint
CREATE TABLE "health_check" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "health_check_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "indexnow_queue" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "indexnow_queue_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"url" text NOT NULL,
	"queued_at" text NOT NULL,
	"source" text DEFAULT 'promote' NOT NULL,
	"priority" integer DEFAULT 4 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_endpoint_moves" (
	"integration_id" text NOT NULL,
	"from_product_a_slug" text NOT NULL,
	"from_product_b_slug" text NOT NULL,
	"moved_at" text NOT NULL,
	CONSTRAINT "integration_endpoint_moves_pk" PRIMARY KEY("integration_id","from_product_a_slug","from_product_b_slug"),
	CONSTRAINT "integration_endpoint_moves_canonical_pair_check" CHECK ("from_product_a_slug" < "from_product_b_slug")
);
--> statement-breakpoint
CREATE TABLE "integration_field_challenges" (
	"id" text PRIMARY KEY NOT NULL,
	"integration_id" text,
	"evidenced_pair_id" text,
	"field" text NOT NULL,
	"current_value" text,
	"proposed_value" text,
	"reason" text NOT NULL,
	"submitter_vendor_id" text NOT NULL,
	"submitted_by" text,
	"routed_to" text NOT NULL,
	"owner_vendor_id" text,
	"status" text DEFAULT 'open' NOT NULL,
	"decision_note" text,
	"decided_by" text,
	"decided_at" text,
	"upstream_linear_issue_id" text,
	"upstream_linear_issue_url" text,
	"workflow_id" text,
	"owner_seat_lapsed_at" text,
	"protest_status" text,
	"protest_basis" text,
	"protest_reason" text,
	"protest_evidence" text,
	"protested_by" text,
	"protested_at" text,
	"protest_reply_due_at" text,
	"protest_reply" text,
	"protest_reply_evidence" text,
	"protest_replied_by" text,
	"protest_replied_at" text,
	"protest_decision_note" text,
	"protest_decided_by" text,
	"protest_decided_at" text,
	"protest_workflow_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "integration_field_challenges_field_check" CHECK ("field" IN ('name', 'mechanism_kind', 'mechanism_name', 'direction', 'description', 'listing_url', 'docs_url', 'website', 'mechanism_url', 'pricing_model', 'maturity', 'owner')),
	CONSTRAINT "integration_field_challenges_anchor_check" CHECK (num_nonnulls("integration_id", "evidenced_pair_id") = 1),
	CONSTRAINT "integration_field_challenges_routed_to_check" CHECK ("routed_to" IN ('owner', 'aeci')),
	CONSTRAINT "integration_field_challenges_status_check" CHECK ("status" IN ('open', 'accepted', 'declined', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "integration_move_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"integration_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"profile_id" text,
	"from_product_id" text NOT NULL,
	"to_product_id" text NOT NULL,
	"reason_code" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'open' NOT NULL,
	"decision_reason" text,
	"decided_by" text,
	"decided_at" text,
	"workflow_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_vendor_links" (
	"id" text PRIMARY KEY NOT NULL,
	"integration_id" text NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"url" text NOT NULL,
	"vendor_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "integration_vendor_links_kind_check" CHECK ("kind" IN ('listing', 'docs'))
);
--> statement-breakpoint
CREATE TABLE "integrations" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"source_product_id" text NOT NULL,
	"target_product_id" text NOT NULL,
	"mechanism_kind" text,
	"mechanism_name" text,
	"direction" text,
	"built_by_vendor_id" text,
	"powered_by_product_id" text,
	"description" text,
	"listing_url" text,
	"docs_url" text,
	"website" text,
	"mechanism_url" text,
	"pricing_model" text,
	"maturity" text,
	"notes" text,
	"pricing_url" text,
	"vendor_edited_at" text,
	"last_reviewed_at" text,
	"maintained_by" text DEFAULT 'aeci' NOT NULL,
	"claimed_at" text,
	"origin" text DEFAULT 'aeci' NOT NULL,
	"retired_at" text,
	"retired_by" text,
	"vetoed_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "integrations_maintained_by_check" CHECK ("maintained_by" IN ('aeci', 'vendor')),
	CONSTRAINT "integrations_mechanism_kind_check" CHECK ("mechanism_kind" IN ('native', 'iPaaS', 'marketplace-app', 'api', 'webhook', 'partner', 'integrator')),
	CONSTRAINT "integrations_direction_check" CHECK ("direction" IN ('a_to_b', 'b_to_a', 'both')),
	CONSTRAINT "integrations_distinct_endpoints_check" CHECK ("source_product_id" <> "target_product_id")
);
--> statement-breakpoint
CREATE TABLE "job_runs" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "job_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"job" text NOT NULL,
	"started_at" text NOT NULL,
	"finished_at" text,
	"outcome" text,
	"detail" jsonb,
	CONSTRAINT "job_runs_outcome_check" CHECK ("outcome" IN ('ok', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "legal_notice_deliveries" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "legal_notice_deliveries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"legal_version_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "legal_notice_reader_deliveries" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "legal_notice_reader_deliveries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"legal_version_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "legal_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"document" text NOT NULL,
	"version" text NOT NULL,
	"effective_at" bigint NOT NULL,
	"summary_json" text NOT NULL,
	"material" boolean NOT NULL,
	"requires_acceptance" boolean NOT NULL,
	"expedited_reason" text,
	"short_window_reason" text,
	"pdf_key" text NOT NULL,
	"pdf_sha256" text NOT NULL,
	"pdf_bytes" integer NOT NULL,
	"published_by" text NOT NULL,
	"published_at" text NOT NULL,
	"notice_enqueued_at" text,
	"notice_vendor_count" integer,
	"first_effective_notice_enqueued_at" text
);
--> statement-breakpoint
CREATE TABLE "license_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"billing_account_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"quantity" integer NOT NULL,
	"starts_at" text,
	"ends_at" text NOT NULL,
	"reference" text,
	"notes" text,
	"items_json" text DEFAULT '[]' NOT NULL,
	"terms_version" text NOT NULL,
	"status" text NOT NULL,
	"granted_by" text,
	"acceptance_id" text,
	"decided_at" text,
	"decided_by" text,
	"withdraw_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "license_release_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"license_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"billing_account_id" text NOT NULL,
	"product_id" text,
	"requested_by" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"decided_by" text,
	"decided_at" text,
	"decision_note" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "license_release_requests_status_check" CHECK ("status" IN ('open', 'approved', 'declined'))
);
--> statement-breakpoint
CREATE TABLE "licenses" (
	"id" text PRIMARY KEY NOT NULL,
	"billing_account_id" text NOT NULL,
	"source" text NOT NULL,
	"starts_at" text NOT NULL,
	"ends_at" text,
	"ended_at" text,
	"end_reason" text,
	"reference" text,
	"stripe_subscription_id" text,
	"assigned_product_id" text,
	"assigned_at" text,
	"release_at_renewal" boolean DEFAULT false NOT NULL,
	"cancel_at_term_end" boolean DEFAULT false NOT NULL,
	"cancel_reason" text,
	"terms_version" text,
	"granted_by" text,
	"expiry_notice_sent_at" text,
	"license_grant_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "listing_hides" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"parent_id" text,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"internal_note" text,
	"received_at" text NOT NULL,
	"source_url" text,
	"set_by" text,
	"set_at" text NOT NULL,
	"restored_by" text,
	"restored_at" text,
	"restore_reason" text
);
--> statement-breakpoint
CREATE TABLE "listing_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"listing_name" text NOT NULL,
	"website" text NOT NULL,
	"submitter_email" text NOT NULL,
	"submitter_name" text,
	"submitter_role" text,
	"submitter_linkedin_url" text,
	"submitter_title" text,
	"company_legal_name" text,
	"company_country" text,
	"body" text DEFAULT '' NOT NULL,
	"found_via" text,
	"found_via_detail" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" text NOT NULL,
	"resolved_at" text,
	"resolved_by" text
);
--> statement-breakpoint
CREATE TABLE "litigation_holds" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"vendor_id" text,
	"reason" text NOT NULL,
	"matter_reference" text,
	"placed_by" text NOT NULL,
	"placed_at" text NOT NULL,
	"released_at" text,
	"released_by" text,
	"release_reason" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mailing_list" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "mailing_list_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email" text NOT NULL,
	"country" text,
	"city" text,
	"region" text,
	"timezone" text,
	"as_organization" text,
	"asn" bigint,
	"metro_code" integer,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"referrer" text,
	"unsubscribe_token" text,
	"unsubscribed_at" text,
	"found_via" text,
	"found_via_detail" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metrics_daily" (
	"day" text NOT NULL,
	"metric" text NOT NULL,
	"value" double precision NOT NULL,
	"source" text DEFAULT 'measured' NOT NULL,
	"computed_at" text NOT NULL,
	CONSTRAINT "metrics_daily_day_metric_pk" PRIMARY KEY("day","metric"),
	CONSTRAINT "metrics_daily_source_check" CHECK ("source" IN ('measured', 'reconstructed'))
);
--> statement-breakpoint
CREATE TABLE "notification_delivery_events" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "notification_delivery_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"svix_id" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"event_type" text NOT NULL,
	"notification_send_id" integer,
	"notification_id" text NOT NULL,
	"tier" text NOT NULL,
	"recipient_hash" text NOT NULL,
	"bounce_type" text,
	"bounce_subtype" text,
	"occurred_at" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
	"profile_id" text PRIMARY KEY NOT NULL,
	"nudges_muted_at" text,
	"mute_token" text NOT NULL,
	"marketing_muted_at" text,
	"marketing_mute_token" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_sends" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "notification_sends_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"notification_id" text NOT NULL,
	"recipient_hash" text NOT NULL,
	"tier" text NOT NULL,
	"outcome" text NOT NULL,
	"provider_message_id" text,
	"dedupe_key" text,
	"entity_type" text,
	"entity_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_click_daily" (
	"day" text NOT NULL,
	"source_entity_type" text NOT NULL,
	"source_key" text NOT NULL,
	"owner_key" text NOT NULL,
	"link_origin" text NOT NULL,
	"link_purpose" text NOT NULL,
	"product_id" text,
	"vendor_id" text,
	"pair_product_a_id" text,
	"pair_product_b_id" text,
	"owner_vendor_id" text,
	"clicks" integer NOT NULL,
	"pulled_at" text NOT NULL,
	CONSTRAINT "outbound_click_daily_pk" PRIMARY KEY("day","source_entity_type","source_key","owner_key","link_origin","link_purpose")
);
--> statement-breakpoint
CREATE TABLE "outbound_click_pulls" (
	"day" text PRIMARY KEY NOT NULL,
	"rows" integer NOT NULL,
	"clicks" integer NOT NULL,
	"unattributed" integer NOT NULL,
	"unresolved" integer DEFAULT 0 NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"pulled_at" text NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_link_checks" (
	"url" text PRIMARY KEY NOT NULL,
	"last_outcome" text NOT NULL,
	"last_status" integer,
	"last_error" text,
	"dead_streak" integer DEFAULT 0 NOT NULL,
	"first_dead_at" text,
	"last_checked_at" text NOT NULL,
	"last_run_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ownership_sync_deliveries" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "ownership_sync_deliveries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"vendor_id" text NOT NULL,
	"reason" text NOT NULL,
	"message_id" text,
	"attempt" integer NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"record_version" integer,
	"owner" text,
	"product_count" integer,
	"integration_count" integer,
	"error" text,
	"duration_ms" integer,
	"schema_version" integer,
	"record_hash" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_view_classification_days" (
	"view_day" text NOT NULL,
	"classifier_version" text NOT NULL,
	"last_evaluated_at" text NOT NULL,
	CONSTRAINT "page_view_classification_days_view_day_classifier_version_pk" PRIMARY KEY("view_day","classifier_version")
);
--> statement-breakpoint
CREATE TABLE "page_view_classifications" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "page_view_classifications_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"page_view_id" integer NOT NULL,
	"class" text NOT NULL,
	"reason_codes" jsonb NOT NULL,
	"classifier_version" text NOT NULL,
	"evaluated_at" text NOT NULL,
	"evidence_from" text NOT NULL,
	"evidence_to" text NOT NULL,
	"view_day" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_view_product_daily" (
	"day" text NOT NULL,
	"product_id" text NOT NULL,
	"human" integer NOT NULL,
	"owner_visit" integer NOT NULL,
	"traffic_class" text NOT NULL,
	"views" integer NOT NULL,
	CONSTRAINT "page_view_product_daily_pk" PRIMARY KEY("day","product_id","human","owner_visit","traffic_class")
);
--> statement-breakpoint
CREATE TABLE "page_view_product_daily_builds" (
	"day" text PRIMARY KEY NOT NULL,
	"classifier_version" text NOT NULL,
	"built_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_views" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "page_views_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"path" text NOT NULL,
	"concrete_path" text,
	"product_id" text,
	"vendor_id" text,
	"pair_product_a_id" text,
	"pair_product_b_id" text,
	"taxonomy_kind" text,
	"taxonomy_id" text,
	"navigation" text,
	"referrer" text,
	"ref_source" text,
	"ref_token" text,
	"cf_country" text,
	"cf_colo" text,
	"cf_asn" bigint,
	"cf_as_organization" text,
	"cf_bot_score" integer,
	"cf_ray" text,
	"cf_verified_bot" boolean,
	"cf_verified_bot_category" text,
	"user_agent_hash" text,
	"locale" text,
	"is_bot" boolean,
	"bot_name" text,
	"bot_purpose" text,
	"referrer_source" text,
	"is_operator" boolean,
	"is_owner_visit" boolean,
	"privacy_signal" boolean,
	"sec_fetch_dest" text,
	"has_accept_language" boolean,
	"has_sec_ch_ua" boolean,
	"tls_version" text,
	"http_protocol" text,
	"client_verdict" text,
	"writer_provenance" text,
	"turnstile_verdict" text,
	"browser_evidence" text,
	"browser_evidence_at" text,
	"dedupe_key" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_views_archive_days" (
	"day" text PRIMARY KEY NOT NULL,
	"page_views_rows" integer NOT NULL,
	"classification_rows" integer NOT NULL,
	"object_key" text NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"archived_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_change_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"kind" text NOT NULL,
	"license_id" text NOT NULL,
	"cause" text NOT NULL,
	"event_at" text NOT NULL,
	"phase" text NOT NULL,
	"due_at" text NOT NULL,
	"r2_key" text,
	"written_at" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "product_audiences" (
	"product_id" text NOT NULL,
	"audience_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_audiences_product_id_audience_id_pk" PRIMARY KEY("product_id","audience_id")
);
--> statement-breakpoint
CREATE TABLE "product_categories" (
	"product_id" text NOT NULL,
	"category_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_categories_product_id_category_id_pk" PRIMARY KEY("product_id","category_id")
);
--> statement-breakpoint
CREATE TABLE "product_data_objects" (
	"product_id" text NOT NULL,
	"data_object_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_data_objects_product_id_data_object_id_pk" PRIMARY KEY("product_id","data_object_id")
);
--> statement-breakpoint
CREATE TABLE "product_extensions" (
	"product_id" text NOT NULL,
	"host_product_id" text NOT NULL,
	"kind" text DEFAULT 'extension' NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_extensions_product_id_host_product_id_pk" PRIMARY KEY("product_id","host_product_id"),
	CONSTRAINT "product_extensions_distinct_check" CHECK ("product_id" <> "host_product_id")
);
--> statement-breakpoint
CREATE TABLE "product_phases" (
	"product_id" text NOT NULL,
	"phase_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_phases_product_id_phase_id_pk" PRIMARY KEY("product_id","phase_id")
);
--> statement-breakpoint
CREATE TABLE "product_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"ref" text NOT NULL,
	"payload" jsonb NOT NULL,
	"proposed_at" text NOT NULL,
	"promote_job_id" text,
	"decision" text,
	"decided_at" text,
	"decided_by" text,
	"created_product_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "product_proposals_decision_check" CHECK ("decision" IS NULL OR "decision" IN ('accepted', 'declined'))
);
--> statement-breakpoint
CREATE TABLE "product_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"context_product_id" text NOT NULL,
	"name" text NOT NULL,
	"maker" text NOT NULL,
	"website" text,
	"body" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolved_product_id" text,
	"decline_reason" text,
	"created_at" text NOT NULL,
	"resolved_at" text,
	"resolved_by" text
);
--> statement-breakpoint
CREATE TABLE "product_trades" (
	"product_id" text NOT NULL,
	"trade_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_trades_product_id_trade_id_pk" PRIMARY KEY("product_id","trade_id")
);
--> statement-breakpoint
CREATE TABLE "product_vendors" (
	"product_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"is_primary" boolean DEFAULT true NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "product_vendors_product_id_vendor_id_pk" PRIMARY KEY("product_id","vendor_id")
);
--> statement-breakpoint
CREATE TABLE "product_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"label" text NOT NULL,
	"released_at" text,
	"sunset_at" text,
	"sort_key" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"summary" text,
	"website" text,
	"tool_integrations_url" text,
	"api_docs_url" text,
	"usefulness" jsonb,
	"usefulness_source" text,
	"data_objects_source" text,
	"vendor_authored_hashes" jsonb,
	"product_role" text DEFAULT 'application' NOT NULL,
	"connector_kind" text,
	"sync_frequency" text,
	"sync_support" text,
	"sync_setup" text,
	"sync_facts_source_url" text,
	"sync_facts_recorded_at" text,
	"logo_url" text,
	"logo_source" text,
	"sourced_logo_url" text,
	"integration_count" integer DEFAULT 0 NOT NULL,
	"review_count" integer DEFAULT 0 NOT NULL,
	"rating_overall_avg" double precision,
	"rating_onboarding_avg" double precision,
	"research_status" text DEFAULT 'pending' NOT NULL,
	"promotion_status" text DEFAULT 'pending' NOT NULL,
	"promoted_at" text,
	"priority_tier" text,
	"google_trends_index" integer,
	"last_reviewed_at" text,
	"maintained_by" text DEFAULT 'aeci' NOT NULL,
	"integrations_reviewed_at" text,
	"description_edited_at" text,
	"profile_edited_at" text,
	"usefulness_edited_at" text,
	"data_objects_edited_at" text,
	"managed_edited_at" text,
	"managed_ended_at" text,
	"hidden_at" text,
	"hidden_hide_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "products_maintained_by_check" CHECK ("maintained_by" IN ('aeci', 'vendor')),
	CONSTRAINT "products_product_role_check" CHECK ("product_role" IN ('application', 'connector', 'hybrid')),
	CONSTRAINT "products_research_status_check" CHECK ("research_status" IN ('pending', 'in_progress', 'done', 'blocked')),
	CONSTRAINT "products_promotion_status_check" CHECK ("promotion_status" IN ('pending', 'ready', 'promoted', 'retracted', 'rejected')),
	CONSTRAINT "products_priority_tier_check" CHECK ("priority_tier" IN ('tier_1', 'tier_2', 'tier_3', 'tier_4', 'tier_5')),
	CONSTRAINT "products_google_trends_check" CHECK ("google_trends_index" BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE "profile_audiences" (
	"profile_id" text NOT NULL,
	"audience_id" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "profile_audiences_profile_id_audience_id_pk" PRIMARY KEY("profile_id","audience_id")
);
--> statement-breakpoint
CREATE TABLE "profile_details" (
	"profile_id" text PRIMARY KEY NOT NULL,
	"company_type" text,
	"company_size" text,
	"primary_role" text,
	"firm_name" text,
	"linkedin_url" text,
	"onboarding_completed_at" text,
	"onboarding_skipped_at" text,
	"found_via" text,
	"found_via_detail" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"display_name" text,
	"role" text DEFAULT 'reviewer' NOT NULL,
	"vendor_id" text,
	"work_email_verified" boolean DEFAULT false NOT NULL,
	"seat_owner" boolean DEFAULT false NOT NULL,
	"trust_tier" text DEFAULT 'standard' NOT NULL,
	"theme_preference" text DEFAULT 'system' NOT NULL,
	"listing_view_preference" text,
	"banned_at" text,
	"ban_reason" text,
	"stack_excluded_from_totals" boolean DEFAULT false NOT NULL,
	"stack_notice_seen_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "profiles_role_check" CHECK ("role" IN ('reviewer', 'admin', 'vendor_admin')),
	CONSTRAINT "profiles_trust_tier_check" CHECK ("trust_tier" IN ('standard', 'verified', 'trusted')),
	CONSTRAINT "profiles_theme_preference_check" CHECK ("theme_preference" IN ('system', 'light', 'dark')),
	CONSTRAINT "profiles_listing_view_preference_check" CHECK ("listing_view_preference" IN ('cards', 'table'))
);
--> statement-breakpoint
CREATE TABLE "promote_jobs" (
	"job_id" text PRIMARY KEY NOT NULL,
	"result" json NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recrawl_queue_causes" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "recrawl_queue_causes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"channel" text NOT NULL,
	"url" text NOT NULL,
	"source" text NOT NULL,
	"audit_log_id" text,
	"vendor_id" text,
	"product_id" text,
	"promote_job_id" text,
	"queued_at" text NOT NULL,
	CONSTRAINT "recrawl_queue_causes_channel_check" CHECK ("channel" IN ('indexnow', 'gsc')),
	CONSTRAINT "recrawl_queue_causes_source_check" CHECK ("source" IN ('vendor', 'promote', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "recrawl_submission_causes" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "recrawl_submission_causes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"submission_id" integer NOT NULL,
	"source" text NOT NULL,
	"audit_log_id" text,
	"vendor_id" text,
	"product_id" text,
	"promote_job_id" text,
	"queued_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recrawl_submissions" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "recrawl_submissions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"url" text NOT NULL,
	"channel" text NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"batch_id" text NOT NULL,
	"priority" integer,
	"submitted_at" text NOT NULL,
	CONSTRAINT "recrawl_submissions_channel_check" CHECK ("channel" IN ('indexnow', 'gsc_manual')),
	CONSTRAINT "recrawl_submissions_outcome_check" CHECK ("outcome" IN ('accepted', 'refused', 'failed', 'requested'))
);
--> statement-breakpoint
CREATE TABLE "request_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"token_hash" text NOT NULL,
	"submitter_email" text NOT NULL,
	"payload" text,
	"terms_version" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"listing_accuracy_version" text,
	"review_guidelines_version" text,
	"created_at" text NOT NULL,
	"expires_at" text NOT NULL,
	"confirmed_at" text
);
--> statement-breakpoint
CREATE TABLE "review_responses" (
	"id" text PRIMARY KEY NOT NULL,
	"review_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"author_profile_id" text,
	"body" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"rejection_reason" text,
	"moderated_by" text,
	"moderated_at" text,
	"published_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "review_responses_status_check" CHECK ("status" IN ('pending', 'published', 'rejected', 'withdrawn', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "review_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"review_id" text NOT NULL,
	"body" text NOT NULL,
	"rating_overall" integer,
	"rating_onboarding" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"rejection_reason" text,
	"moderated_by" text,
	"moderated_at" text,
	"published_at" text,
	"toxicity_score" integer,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "review_updates_rating_overall_check" CHECK ("rating_overall" BETWEEN 1 AND 5),
	CONSTRAINT "review_updates_rating_onboarding_check" CHECK ("rating_onboarding" BETWEEN 1 AND 5),
	CONSTRAINT "review_updates_ratings_pair_check" CHECK (("rating_overall" IS NULL) = ("rating_onboarding" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"reviewer_id" text,
	"anonymized_at" text,
	"rating_overall" integer NOT NULL,
	"rating_onboarding" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"role_at_company" text,
	"years_using" integer,
	"would_recommend" text,
	"reviewer_firm" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"rejection_reason" text,
	"moderated_at" text,
	"moderated_by" text,
	"toxicity_score" integer,
	"removed_at" text,
	"removal_reason" text,
	"withdrawn_at" text,
	"withdrawal_note" text,
	"locale" text DEFAULT 'en-US' NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "reviews_rating_overall_check" CHECK ("rating_overall" BETWEEN 1 AND 5),
	CONSTRAINT "reviews_rating_onboarding_check" CHECK ("rating_onboarding" BETWEEN 1 AND 5),
	CONSTRAINT "reviews_role_at_company_check" CHECK ("role_at_company" IN ('practitioner', 'manager', 'IT', 'exec', 'other')),
	CONSTRAINT "reviews_would_recommend_check" CHECK ("would_recommend" IN ('yes', 'no', 'maybe')),
	CONSTRAINT "reviews_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected', 'archived', 'removed', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "search_console_daily" (
	"day" text NOT NULL,
	"engine" text NOT NULL,
	"host" text NOT NULL,
	"url" text NOT NULL,
	"period_days" integer,
	"product_id" text,
	"vendor_id" text,
	"pair_product_a_id" text,
	"pair_product_b_id" text,
	"impressions" integer NOT NULL,
	"clicks" integer NOT NULL,
	"ctr" double precision,
	"position" double precision,
	"fetched_at" text NOT NULL,
	CONSTRAINT "search_console_daily_day_engine_host_url_pk" PRIMARY KEY("day","engine","host","url")
);
--> statement-breakpoint
CREATE TABLE "search_console_pulls" (
	"engine" text NOT NULL,
	"host" text NOT NULL,
	"day" text NOT NULL,
	"rows" integer NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"fetched_at" text NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "search_console_pulls_engine_host_day_pk" PRIMARY KEY("engine","host","day")
);
--> statement-breakpoint
CREATE TABLE "search_console_query_windows" (
	"engine" text NOT NULL,
	"host" text NOT NULL,
	"url" text NOT NULL,
	"window_end" text NOT NULL,
	"window_start" text NOT NULL,
	"distinct_queries" integer NOT NULL,
	"named_clicks" integer NOT NULL,
	"named_impressions" integer NOT NULL,
	"top_queries" jsonb NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"product_id" text,
	"vendor_id" text,
	"pair_product_a_id" text,
	"pair_product_b_id" text,
	"fetched_at" text NOT NULL,
	CONSTRAINT "search_console_query_windows_engine_host_url_window_end_pk" PRIMARY KEY("engine","host","url","window_end")
);
--> statement-breakpoint
CREATE TABLE "search_console_url_status" (
	"engine" text NOT NULL,
	"url" text NOT NULL,
	"host" text NOT NULL,
	"verdict" text,
	"coverage_state" text,
	"last_crawled_at" text,
	"discovered_at" text,
	"canonical_url" text,
	"http_status" integer,
	"product_id" text,
	"vendor_id" text,
	"pair_product_a_id" text,
	"pair_product_b_id" text,
	"checked_at" text NOT NULL,
	CONSTRAINT "search_console_url_status_engine_url_pk" PRIMARY KEY("engine","url")
);
--> statement-breakpoint
CREATE TABLE "search_console_window_pulls" (
	"engine" text NOT NULL,
	"host" text NOT NULL,
	"window_end" text NOT NULL,
	"window_start" text NOT NULL,
	"rows" integer NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"fetched_at" text NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "search_console_window_pulls_engine_host_window_end_pk" PRIMARY KEY("engine","host","window_end")
);
--> statement-breakpoint
CREATE TABLE "slug_redirects" (
	"entity" text NOT NULL,
	"from_slug" text NOT NULL,
	"to_slug" text NOT NULL,
	"reason" text,
	"created_at" text NOT NULL,
	CONSTRAINT "slug_redirects_entity_from_slug_pk" PRIMARY KEY("entity","from_slug"),
	CONSTRAINT "slug_redirects_entity_check" CHECK ("entity" IN ('product', 'vendor', 'category', 'audience', 'phase', 'trade')),
	CONSTRAINT "slug_redirects_distinct_check" CHECK ("from_slug" <> "to_slug")
);
--> statement-breakpoint
CREATE TABLE "stack_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"label" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stack_items" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"product_id" text NOT NULL,
	"group_id" text,
	"added_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stats_cache" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"computed_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stripe_events" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"received_at" text NOT NULL,
	"outcome" text NOT NULL,
	"subscription_id" text
);
--> statement-breakpoint
CREATE TABLE "sync_service_pair_contests" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"integration_id" text,
	"evidenced_pair_id" text,
	"claim_id" text,
	"current_direction" text,
	"proposed_direction" text,
	"reason" text NOT NULL,
	"submitter_vendor_id" text NOT NULL,
	"submitted_by" text,
	"routed_to" text NOT NULL,
	"owner_vendor_id" text,
	"status" text DEFAULT 'open' NOT NULL,
	"decision_note" text,
	"decided_by" text,
	"decided_at" text,
	"accept_mode" text,
	"protest_status" text,
	"protest_basis" text,
	"protest_reason" text,
	"protested_by" text,
	"protested_at" text,
	"protest_decision_note" text,
	"protest_decided_by" text,
	"protest_decided_at" text,
	"protest_evidence" text,
	"protest_reply_due_at" text,
	"protest_reply" text,
	"protest_reply_evidence" text,
	"protest_replied_by" text,
	"protest_replied_at" text,
	"workflow_id" text,
	"protest_workflow_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "sync_service_pair_contests_anchor_check" CHECK (num_nonnulls("integration_id", "evidenced_pair_id") = 1),
	CONSTRAINT "sync_service_pair_contests_kind_check" CHECK ("kind" IN ('existence', 'data_flow')),
	CONSTRAINT "sync_service_pair_contests_claim_check" CHECK (("kind" = 'data_flow') = ("claim_id" IS NOT NULL)),
	CONSTRAINT "sync_service_pair_contests_direction_check" CHECK ("proposed_direction" IS NULL OR "proposed_direction" IN ('a_to_b', 'b_to_a', 'both')),
	CONSTRAINT "sync_service_pair_contests_routed_check" CHECK ("routed_to" IN ('owner', 'aeci')),
	CONSTRAINT "sync_service_pair_contests_status_check" CHECK ("status" IN ('open', 'accepted', 'declined', 'withdrawn')),
	CONSTRAINT "sync_service_pair_contests_protest_status_check" CHECK ("protest_status" IS NULL OR "protest_status" IN ('open', 'upheld', 'rejected', 'withdrawn')),
	CONSTRAINT "sync_service_pair_contests_protest_basis_check" CHECK ("protest_basis" IS NULL OR "protest_basis" IN ('declined', 'silence'))
);
--> statement-breakpoint
CREATE TABLE "sync_service_pair_vetoes" (
	"id" text PRIMARY KEY NOT NULL,
	"integration_id" text,
	"evidenced_pair_id" text,
	"connector_product_id" text NOT NULL,
	"product_a_id" text NOT NULL,
	"product_b_id" text NOT NULL,
	"vendor_id" text,
	"vendor_name" text,
	"reason" text NOT NULL,
	"reason_code" text,
	"filed_by" text,
	"filed_at" text NOT NULL,
	"ended_at" text,
	"ended_how" text,
	"ended_by" text,
	"end_note" text,
	"end_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "sync_service_pair_vetoes_anchor_check" CHECK (("integration_id" IS NULL) OR ("evidenced_pair_id" IS NULL)),
	CONSTRAINT "sync_service_pair_vetoes_order_check" CHECK ("product_a_id" < "product_b_id"),
	CONSTRAINT "sync_service_pair_vetoes_ended_how_check" CHECK ("ended_how" IS NULL OR "ended_how" IN ('withdrawn', 'lifted'))
);
--> statement-breakpoint
CREATE TABLE "sync_service_veto_objections" (
	"id" text PRIMARY KEY NOT NULL,
	"veto_id" text NOT NULL,
	"vendor_id" text,
	"vendor_name" text,
	"ground" text NOT NULL,
	"explanation" text NOT NULL,
	"source_url" text,
	"filed_by" text,
	"status" text DEFAULT 'open' NOT NULL,
	"decision_note" text,
	"decided_by" text,
	"decided_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "sync_service_veto_objections_ground_check" CHECK ("ground" IN ('unauthorised_account', 'wrong_product', 'reason_plainly_false')),
	CONSTRAINT "sync_service_veto_objections_status_check" CHECK ("status" IN ('open', 'accepted', 'declined', 'closed')),
	CONSTRAINT "sync_service_veto_objections_source_check" CHECK ("ground" <> 'reason_plainly_false' OR "source_url" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "taxonomy_audiences" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"display_order" integer,
	"product_count" integer DEFAULT 0 NOT NULL,
	"integration_count" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "taxonomy_categories" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"display_order" integer,
	"product_count" integer DEFAULT 0 NOT NULL,
	"integration_count" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "taxonomy_data_objects" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"display_order" integer,
	"aliases" jsonb,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "taxonomy_phases" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"display_order" integer,
	"product_count" integer DEFAULT 0 NOT NULL,
	"integration_count" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "taxonomy_trades" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"display_order" integer,
	"aliases" jsonb,
	"product_count" integer DEFAULT 0 NOT NULL,
	"integration_count" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "terms_acceptances" (
	"id" text PRIMARY KEY NOT NULL,
	"document" text NOT NULL,
	"version" text NOT NULL,
	"legal_version_id" text,
	"profile_id" text NOT NULL,
	"email" text NOT NULL,
	"accepted_at" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"checkbox_label" text NOT NULL,
	"checkbox_label_sha256" text NOT NULL,
	"checkbox_default_unticked" boolean NOT NULL,
	"pdf_sha256" text,
	"evidence_removed_at" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "translations" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"locale" text NOT NULL,
	"field" text NOT NULL,
	"value" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "translations_entity_type_check" CHECK ("entity_type" IN ('product', 'vendor', 'category', 'audience', 'phase', 'integration'))
);
--> statement-breakpoint
CREATE TABLE "user_activity_daily" (
	"user_id" text NOT NULL,
	"day" text NOT NULL,
	"role" text NOT NULL,
	"vendor_id" text,
	"first_seen_at" text NOT NULL,
	"last_seen_at" text NOT NULL,
	"surfaces" integer DEFAULT 0 NOT NULL,
	"arrival_utm_source" text,
	"arrival_utm_campaign" text,
	"arrival_notification_id" text,
	"arrival_at" text,
	CONSTRAINT "user_activity_daily_user_id_day_pk" PRIMARY KEY("user_id","day")
);
--> statement-breakpoint
CREATE TABLE "vendor_abuse_cost_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"suspension_id" text NOT NULL,
	"kind" text NOT NULL,
	"work_date" text NOT NULL,
	"description" text NOT NULL,
	"minutes" integer,
	"amount_cents" integer,
	"logged_at" text NOT NULL,
	"logged_by" text NOT NULL,
	"voided_at" text,
	"voided_by" text,
	"void_reason" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_activity_daily" (
	"day" text NOT NULL,
	"vendor_id" text NOT NULL,
	"seats" integer NOT NULL,
	"pending_invites" integer NOT NULL,
	"active_users_1d" integer NOT NULL,
	"active_users_7d" integer NOT NULL,
	"active_users_30d" integer NOT NULL,
	"entitlement_tier" text,
	"entitlement_status" text,
	"effective_tier" text NOT NULL,
	"open_contests_owned" integer NOT NULL,
	"open_contests_filed" integer NOT NULL,
	"data_flows_confirmed" integer NOT NULL,
	"products_total" integer NOT NULL,
	"products_confirmed" integer NOT NULL,
	"computed_at" text NOT NULL,
	CONSTRAINT "vendor_activity_daily_day_vendor_id_pk" PRIMARY KEY("day","vendor_id")
);
--> statement-breakpoint
CREATE TABLE "vendor_logo_uploads" (
	"vendor_id" text NOT NULL,
	"path" text NOT NULL,
	CONSTRAINT "vendor_logo_uploads_vendor_id_path_pk" PRIMARY KEY("vendor_id","path")
);
--> statement-breakpoint
CREATE TABLE "vendor_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"submitter_email" text NOT NULL,
	"submitter_name" text,
	"submitter_role" text,
	"submitter_linkedin_url" text,
	"submitter_title" text,
	"company_legal_name" text,
	"context_product_id" text,
	"routed_to_owners_at" text,
	"owner_fallback_at" text,
	"found_via" text,
	"found_via_detail" text,
	"claim_offer_id" text,
	"domain_match" text DEFAULT 'pending' NOT NULL,
	"body" text NOT NULL,
	"source_url" text,
	"admin_notes" text,
	"status" text DEFAULT 'open' NOT NULL,
	"linear_issue_id" text,
	"linear_issue_url" text,
	"duplicate_of_request_id" text,
	"created_at" text NOT NULL,
	"resolved_at" text,
	"resolved_by" text,
	CONSTRAINT "vendor_requests_kind_check" CHECK ("kind" IN ('claim', 'correction')),
	CONSTRAINT "vendor_requests_target_type_check" CHECK ("target_type" IN ('product', 'vendor')),
	CONSTRAINT "vendor_requests_domain_match_check" CHECK ("domain_match" IN ('pending', 'match', 'no_match', 'manual_review')),
	CONSTRAINT "vendor_requests_status_check" CHECK ("status" IN ('open', 'in_review', 'resolved', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "vendor_seat_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"email" text NOT NULL,
	"token" text NOT NULL,
	"invited_by_id" text,
	"expires_at" text NOT NULL,
	"accepted_at" text,
	"revoked_at" text,
	"last_sent_at" text,
	"send_count" integer DEFAULT 1 NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_suspensions" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" text NOT NULL,
	"kind" text NOT NULL,
	"rule" text NOT NULL,
	"evidence" text NOT NULL,
	"reason" text NOT NULL,
	"suspended_at" text NOT NULL,
	"suspended_by" text NOT NULL,
	"notice_sent_at" text,
	"resolution" text,
	"resolved_at" text,
	"resolved_by" text,
	"resolution_reason" text,
	"stage_2_finding" text,
	"stage_2_notice_sent_at" text,
	"statement" jsonb,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_termination_refunds" (
	"id" text PRIMARY KEY NOT NULL,
	"suspension_id" text NOT NULL,
	"license_id" text,
	"stripe_subscription_id" text,
	"stripe_invoice_id" text,
	"stripe_payment_intent_id" text,
	"paid_cents" integer NOT NULL,
	"gross_cents" integer NOT NULL,
	"cost_applied_cents" integer NOT NULL,
	"refund_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"stripe_refund_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendors" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"company_name" text NOT NULL,
	"description" text,
	"website" text,
	"headquarters" text,
	"founded_year" integer,
	"public_private" text,
	"parent_company" text,
	"company_size" text,
	"funding_stage" text,
	"ownership_type" text,
	"headquarters_source_url" text,
	"headquarters_checked_at" text,
	"founded_year_source_url" text,
	"founded_year_checked_at" text,
	"company_size_source_url" text,
	"company_size_checked_at" text,
	"public_private_source_url" text,
	"public_private_checked_at" text,
	"parent_company_source_url" text,
	"parent_company_checked_at" text,
	"funding_source_url" text,
	"funding_checked_at" text,
	"linkedin_url" text,
	"x_url" text,
	"facebook_url" text,
	"instagram_url" text,
	"youtube_url" text,
	"wiki_url" text,
	"github_org" text,
	"phone_number" text,
	"contact_email" text,
	"logo_url" text,
	"logo_source" text,
	"verified" boolean DEFAULT false NOT NULL,
	"promotion_status" text DEFAULT 'pending' NOT NULL,
	"last_reviewed_at" text,
	"maintained_by" text DEFAULT 'aeci' NOT NULL,
	"owned_at" text,
	"claim_ended_at" text,
	"legal_name" text,
	"brand_assets_hold_at" text,
	"brand_assets_removed_at" text,
	"sourced_logo_url" text,
	"plan_ended_at" text,
	"hidden_at" text,
	"hidden_hide_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "vendors_maintained_by_check" CHECK ("maintained_by" IN ('aeci', 'vendor')),
	CONSTRAINT "vendors_public_private_check" CHECK ("public_private" IN ('public', 'private')),
	CONSTRAINT "vendors_promotion_status_check" CHECK ("promotion_status" IN ('pending', 'ready', 'promoted', 'retracted', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "workflow_instances" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"current_state" text NOT NULL,
	"linear_issue_id" text,
	"initiated_by" text,
	"initiated_at" text NOT NULL,
	"completed_at" text,
	"final_outcome" text,
	CONSTRAINT "workflow_instances_type_check" CHECK ("workflow_type" IN ('vendor_claim', 'review_moderation', 'correction_request', 'reviewer_ban')),
	CONSTRAINT "workflow_instances_final_outcome_check" CHECK ("final_outcome" IN ('approved', 'rejected', 'cancelled', 'completed'))
);
--> statement-breakpoint
CREATE TABLE "workflow_transitions" (
	"id" text PRIMARY KEY NOT NULL,
	"workflow_id" text NOT NULL,
	"from_state" text,
	"to_state" text NOT NULL,
	"actor_id" text,
	"reason" text,
	"metadata" jsonb,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_vendor_request_id_vendor_requests_id_fk" FOREIGN KEY ("vendor_request_id") REFERENCES "public"."vendor_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_listing_request_id_listing_requests_id_fk" FOREIGN KEY ("listing_request_id") REFERENCES "public"."listing_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_introduced_version_id_product_versions_id_fk" FOREIGN KEY ("introduced_version_id") REFERENCES "public"."product_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_deprecated_version_id_product_versions_id_fk" FOREIGN KEY ("deprecated_version_id") REFERENCES "public"."product_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attestations" ADD CONSTRAINT "attestations_attested_by_vendor_id_vendors_id_fk" FOREIGN KEY ("attested_by_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_profiles_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_aeci_corrections" ADD CONSTRAINT "claim_aeci_corrections_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_aeci_corrections" ADD CONSTRAINT "claim_aeci_corrections_replacement_claim_id_claims_id_fk" FOREIGN KEY ("replacement_claim_id") REFERENCES "public"."claims"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_aeci_corrections" ADD CONSTRAINT "claim_aeci_corrections_created_by_profiles_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_aeci_corrections" ADD CONSTRAINT "claim_aeci_corrections_retracted_by_profiles_id_fk" FOREIGN KEY ("retracted_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_owner_answers" ADD CONSTRAINT "claim_owner_answers_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_owner_answers" ADD CONSTRAINT "claim_owner_answers_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_acknowledgments" ADD CONSTRAINT "claim_thread_acknowledgments_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_messages" ADD CONSTRAINT "claim_thread_messages_thread_id_claim_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."claim_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_messages" ADD CONSTRAINT "claim_thread_messages_author_profile_id_profiles_id_fk" FOREIGN KEY ("author_profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_messages" ADD CONSTRAINT "claim_thread_messages_author_vendor_id_vendors_id_fk" FOREIGN KEY ("author_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_reads" ADD CONSTRAINT "claim_thread_reads_thread_id_claim_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."claim_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_thread_reads" ADD CONSTRAINT "claim_thread_reads_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_threads" ADD CONSTRAINT "claim_threads_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_threads" ADD CONSTRAINT "claim_threads_vendor_a_id_vendors_id_fk" FOREIGN KEY ("vendor_a_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_threads" ADD CONSTRAINT "claim_threads_vendor_b_id_vendors_id_fk" FOREIGN KEY ("vendor_b_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_connector_pair_id_connector_pairs_id_fk" FOREIGN KEY ("connector_pair_id") REFERENCES "public"."connector_pairs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_data_object_id_taxonomy_data_objects_id_fk" FOREIGN KEY ("data_object_id") REFERENCES "public"."taxonomy_data_objects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_created_by_vendor_id_vendors_id_fk" FOREIGN KEY ("created_by_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_conn_evidenced_pair_fk" FOREIGN KEY ("connector_evidenced_pair_id") REFERENCES "public"."connector_evidenced_pairs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_catalog_surfaces" ADD CONSTRAINT "connector_catalog_surfaces_catalog_id_connector_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."connector_catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_catalogs" ADD CONSTRAINT "connector_catalogs_connector_product_id_products_id_fk" FOREIGN KEY ("connector_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidenced_pairs" ADD CONSTRAINT "connector_evidenced_pairs_connector_product_id_products_id_fk" FOREIGN KEY ("connector_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidenced_pairs" ADD CONSTRAINT "connector_evidenced_pairs_product_a_id_products_id_fk" FOREIGN KEY ("product_a_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidenced_pairs" ADD CONSTRAINT "connector_evidenced_pairs_product_b_id_products_id_fk" FOREIGN KEY ("product_b_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_evidenced_pairs" ADD CONSTRAINT "connector_evidenced_pairs_built_by_vendor_id_vendors_id_fk" FOREIGN KEY ("built_by_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_pairs" ADD CONSTRAINT "connector_pairs_catalog_id_connector_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."connector_catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_pairs" ADD CONSTRAINT "connector_pairs_stub_a_id_connector_stubs_id_fk" FOREIGN KEY ("stub_a_id") REFERENCES "public"."connector_stubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_pairs" ADD CONSTRAINT "connector_pairs_stub_b_id_connector_stubs_id_fk" FOREIGN KEY ("stub_b_id") REFERENCES "public"."connector_stubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_stub_mappings" ADD CONSTRAINT "connector_stub_mappings_stub_id_connector_stubs_id_fk" FOREIGN KEY ("stub_id") REFERENCES "public"."connector_stubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_stub_mappings" ADD CONSTRAINT "connector_stub_mappings_catalog_id_connector_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."connector_catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_stub_mappings" ADD CONSTRAINT "connector_stub_mappings_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_stubs" ADD CONSTRAINT "connector_stubs_catalog_id_connector_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."connector_catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_submitter_vendor_id_vendors_id_fk" FOREIGN KEY ("submitter_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_submitted_by_profiles_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_owner_vendor_id_vendors_id_fk" FOREIGN KEY ("owner_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_decided_by_profiles_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_protested_by_profiles_id_fk" FOREIGN KEY ("protested_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_protest_replied_by_profiles_id_fk" FOREIGN KEY ("protest_replied_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_protest_decided_by_profiles_id_fk" FOREIGN KEY ("protest_decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_protest_workflow_fk" FOREIGN KEY ("protest_workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_workflow_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_field_challenges" ADD CONSTRAINT "integration_field_challenges_evidenced_pair_fk" FOREIGN KEY ("evidenced_pair_id") REFERENCES "public"."connector_evidenced_pairs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_move_requests" ADD CONSTRAINT "integration_move_requests_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_move_requests" ADD CONSTRAINT "integration_move_requests_decided_by_profiles_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_move_requests" ADD CONSTRAINT "integration_move_requests_workflow_id_workflow_instances_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_vendor_links" ADD CONSTRAINT "integration_vendor_links_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_vendor_links" ADD CONSTRAINT "integration_vendor_links_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_source_product_id_products_id_fk" FOREIGN KEY ("source_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_target_product_id_products_id_fk" FOREIGN KEY ("target_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_built_by_vendor_id_vendors_id_fk" FOREIGN KEY ("built_by_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_powered_by_product_id_products_id_fk" FOREIGN KEY ("powered_by_product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_grants" ADD CONSTRAINT "license_grants_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_release_requests" ADD CONSTRAINT "license_release_requests_license_id_licenses_id_fk" FOREIGN KEY ("license_id") REFERENCES "public"."licenses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licenses" ADD CONSTRAINT "licenses_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "licenses" ADD CONSTRAINT "licenses_assigned_product_id_products_id_fk" FOREIGN KEY ("assigned_product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_click_daily" ADD CONSTRAINT "outbound_click_daily_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_click_daily" ADD CONSTRAINT "outbound_click_daily_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_click_daily" ADD CONSTRAINT "outbound_click_daily_pair_product_a_id_products_id_fk" FOREIGN KEY ("pair_product_a_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_click_daily" ADD CONSTRAINT "outbound_click_daily_pair_product_b_id_products_id_fk" FOREIGN KEY ("pair_product_b_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_click_daily" ADD CONSTRAINT "outbound_click_daily_owner_vendor_id_vendors_id_fk" FOREIGN KEY ("owner_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_view_classifications" ADD CONSTRAINT "page_view_classifications_page_view_id_page_views_id_fk" FOREIGN KEY ("page_view_id") REFERENCES "public"."page_views"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_view_product_daily" ADD CONSTRAINT "page_view_product_daily_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_pair_product_a_id_products_id_fk" FOREIGN KEY ("pair_product_a_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_views" ADD CONSTRAINT "page_views_pair_product_b_id_products_id_fk" FOREIGN KEY ("pair_product_b_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_audiences" ADD CONSTRAINT "product_audiences_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_audiences" ADD CONSTRAINT "product_audiences_audience_id_taxonomy_audiences_id_fk" FOREIGN KEY ("audience_id") REFERENCES "public"."taxonomy_audiences"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_category_id_taxonomy_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."taxonomy_categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_data_objects" ADD CONSTRAINT "product_data_objects_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_data_objects" ADD CONSTRAINT "product_data_objects_data_object_id_taxonomy_data_objects_id_fk" FOREIGN KEY ("data_object_id") REFERENCES "public"."taxonomy_data_objects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_extensions" ADD CONSTRAINT "product_extensions_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_extensions" ADD CONSTRAINT "product_extensions_host_product_id_products_id_fk" FOREIGN KEY ("host_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_phases" ADD CONSTRAINT "product_phases_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_phases" ADD CONSTRAINT "product_phases_phase_id_taxonomy_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."taxonomy_phases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_proposals" ADD CONSTRAINT "product_proposals_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_trades" ADD CONSTRAINT "product_trades_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_trades" ADD CONSTRAINT "product_trades_trade_id_taxonomy_trades_id_fk" FOREIGN KEY ("trade_id") REFERENCES "public"."taxonomy_trades"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_vendors" ADD CONSTRAINT "product_vendors_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_vendors" ADD CONSTRAINT "product_vendors_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_versions" ADD CONSTRAINT "product_versions_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_audiences" ADD CONSTRAINT "profile_audiences_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_audiences" ADD CONSTRAINT "profile_audiences_audience_id_taxonomy_audiences_id_fk" FOREIGN KEY ("audience_id") REFERENCES "public"."taxonomy_audiences"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_details" ADD CONSTRAINT "profile_details_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_responses" ADD CONSTRAINT "review_responses_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_responses" ADD CONSTRAINT "review_responses_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_responses" ADD CONSTRAINT "review_responses_author_profile_id_profiles_id_fk" FOREIGN KEY ("author_profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_responses" ADD CONSTRAINT "review_responses_moderated_by_profiles_id_fk" FOREIGN KEY ("moderated_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_updates" ADD CONSTRAINT "review_updates_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_updates" ADD CONSTRAINT "review_updates_moderated_by_profiles_id_fk" FOREIGN KEY ("moderated_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_reviewer_id_profiles_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_moderated_by_profiles_id_fk" FOREIGN KEY ("moderated_by") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_daily" ADD CONSTRAINT "search_console_daily_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_daily" ADD CONSTRAINT "search_console_daily_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_daily" ADD CONSTRAINT "search_console_daily_pair_product_a_id_products_id_fk" FOREIGN KEY ("pair_product_a_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_daily" ADD CONSTRAINT "search_console_daily_pair_product_b_id_products_id_fk" FOREIGN KEY ("pair_product_b_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_query_windows" ADD CONSTRAINT "search_console_query_windows_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_query_windows" ADD CONSTRAINT "search_console_query_windows_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_query_windows" ADD CONSTRAINT "search_console_query_windows_pair_product_a_id_products_id_fk" FOREIGN KEY ("pair_product_a_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_query_windows" ADD CONSTRAINT "search_console_query_windows_pair_product_b_id_products_id_fk" FOREIGN KEY ("pair_product_b_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_url_status" ADD CONSTRAINT "search_console_url_status_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_url_status" ADD CONSTRAINT "search_console_url_status_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_url_status" ADD CONSTRAINT "search_console_url_status_pair_product_a_id_products_id_fk" FOREIGN KEY ("pair_product_a_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_console_url_status" ADD CONSTRAINT "search_console_url_status_pair_product_b_id_products_id_fk" FOREIGN KEY ("pair_product_b_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stack_groups" ADD CONSTRAINT "stack_groups_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stack_items" ADD CONSTRAINT "stack_items_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stack_items" ADD CONSTRAINT "stack_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stack_items" ADD CONSTRAINT "stack_items_group_id_stack_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."stack_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_submitter_vendor_id_vendors_id_fk" FOREIGN KEY ("submitter_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_submitted_by_profiles_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_owner_vendor_id_vendors_id_fk" FOREIGN KEY ("owner_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_decided_by_profiles_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_protested_by_profiles_id_fk" FOREIGN KEY ("protested_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_protest_decided_by_profiles_id_fk" FOREIGN KEY ("protest_decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_protest_replied_by_profiles_id_fk" FOREIGN KEY ("protest_replied_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_workflow_id_workflow_instances_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_protest_workflow_fk" FOREIGN KEY ("protest_workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_contests" ADD CONSTRAINT "sync_service_pair_contests_evidenced_pair_fk" FOREIGN KEY ("evidenced_pair_id") REFERENCES "public"."connector_evidenced_pairs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_connector_product_id_products_id_fk" FOREIGN KEY ("connector_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_product_a_id_products_id_fk" FOREIGN KEY ("product_a_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_product_b_id_products_id_fk" FOREIGN KEY ("product_b_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_filed_by_profiles_id_fk" FOREIGN KEY ("filed_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_ended_by_profiles_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_pair_vetoes" ADD CONSTRAINT "sync_service_pair_vetoes_evidenced_pair_fk" FOREIGN KEY ("evidenced_pair_id") REFERENCES "public"."connector_evidenced_pairs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_veto_objections" ADD CONSTRAINT "sync_service_veto_objections_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_veto_objections" ADD CONSTRAINT "sync_service_veto_objections_filed_by_profiles_id_fk" FOREIGN KEY ("filed_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_veto_objections" ADD CONSTRAINT "sync_service_veto_objections_decided_by_profiles_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_service_veto_objections" ADD CONSTRAINT "sync_service_veto_objections_veto_fk" FOREIGN KEY ("veto_id") REFERENCES "public"."sync_service_pair_vetoes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_abuse_cost_entries" ADD CONSTRAINT "vendor_abuse_cost_entries_suspension_fk" FOREIGN KEY ("suspension_id") REFERENCES "public"."vendor_suspensions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_requests" ADD CONSTRAINT "vendor_requests_resolved_by_profiles_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_requests" ADD CONSTRAINT "vendor_requests_duplicate_of_fk" FOREIGN KEY ("duplicate_of_request_id") REFERENCES "public"."vendor_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_seat_invites" ADD CONSTRAINT "vendor_seat_invites_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_seat_invites" ADD CONSTRAINT "vendor_seat_invites_invited_by_id_profiles_id_fk" FOREIGN KEY ("invited_by_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_suspensions" ADD CONSTRAINT "vendor_suspensions_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_termination_refunds" ADD CONSTRAINT "vendor_termination_refunds_suspension_fk" FOREIGN KEY ("suspension_id") REFERENCES "public"."vendor_suspensions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_instances" ADD CONSTRAINT "workflow_instances_initiated_by_profiles_id_fk" FOREIGN KEY ("initiated_by") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_workflow_id_workflow_instances_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflow_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_actor_id_profiles_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "acceptance_chain_exports_tsa_status_idx" ON "acceptance_chain_exports" USING btree ("tsa_status","seq");--> statement-breakpoint
CREATE INDEX "agreement_acceptances_vendor_idx" ON "agreement_acceptances" USING btree ("vendor_id");--> statement-breakpoint
CREATE INDEX "agreement_acceptances_billing_account_idx" ON "agreement_acceptances" USING btree ("billing_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agreement_acceptances_stripe_session_key" ON "agreement_acceptances" USING btree ("stripe_checkout_session_id") WHERE "stripe_checkout_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "asn_registry_fetched_at_idx" ON "asn_registry" USING btree ("fetched_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attestations_slot_key" ON "attestations" USING btree ("claim_id","source") WHERE "retracted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "attestations_active_idx" ON "attestations" USING btree ("claim_id") WHERE "retracted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "attestations_claim_idx" ON "attestations" USING btree ("claim_id","updated_at");--> statement-breakpoint
CREATE INDEX "audit_log_entity_idx" ON "audit_log" USING btree ("entity_type","entity_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_log_action_idx" ON "audit_log" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "audit_log_created_at_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor_id","created_at") WHERE "actor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_log_vendor_idx" ON "audit_log" USING btree ("vendor_id","created_at") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_log_product_idx" ON "audit_log" USING btree ("product_id","created_at") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_accounts_vendor_key" ON "billing_accounts" USING btree ("vendor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_accounts_stripe_customer_key" ON "billing_accounts" USING btree ("stripe_customer_id") WHERE "stripe_customer_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "claim_aeci_corrections_live_key" ON "claim_aeci_corrections" USING btree ("claim_id") WHERE "retracted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "claim_aeci_corrections_claim_idx" ON "claim_aeci_corrections" USING btree ("claim_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "claim_offers_token_hash_key" ON "claim_offers" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "claim_offers_vendor_email_idx" ON "claim_offers" USING btree ("vendor_id","email");--> statement-breakpoint
CREATE INDEX "claim_offers_email_idx" ON "claim_offers" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "claim_owner_answers_live_key" ON "claim_owner_answers" USING btree ("claim_id") WHERE "retracted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "claim_owner_answers_claim_idx" ON "claim_owner_answers" USING btree ("claim_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "claim_thread_acknowledgments_key" ON "claim_thread_acknowledgments" USING btree ("vendor_id","integration_id","other_vendor_id","text_version");--> statement-breakpoint
CREATE INDEX "claim_thread_acknowledgments_profile_idx" ON "claim_thread_acknowledgments" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "claim_thread_messages_thread_created_idx" ON "claim_thread_messages" USING btree ("thread_id","created_at","id");--> statement-breakpoint
CREATE INDEX "claim_thread_reads_profile_idx" ON "claim_thread_reads" USING btree ("profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "claim_threads_claim_key" ON "claim_threads" USING btree ("claim_id") WHERE "claim_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "claim_threads_vendor_a_idx" ON "claim_threads" USING btree ("vendor_a_id");--> statement-breakpoint
CREATE INDEX "claim_threads_vendor_b_idx" ON "claim_threads" USING btree ("vendor_b_id");--> statement-breakpoint
CREATE UNIQUE INDEX "claims_identity_key" ON "claims" USING btree ("anchor_id","data_object_id","direction");--> statement-breakpoint
CREATE INDEX "claims_data_object_idx" ON "claims" USING btree ("data_object_id");--> statement-breakpoint
CREATE INDEX "claims_integration_idx" ON "claims" USING btree ("integration_id") WHERE "integration_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "claims_evidenced_pair_idx" ON "claims" USING btree ("connector_evidenced_pair_id") WHERE "connector_evidenced_pair_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "claims_connector_pair_idx" ON "claims" USING btree ("connector_pair_id") WHERE "connector_pair_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_catalog_surfaces_role_idx" ON "connector_catalog_surfaces" USING btree ("catalog_id","surface_role");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_catalogs_product_idx" ON "connector_catalogs" USING btree ("connector_product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_evidenced_pairs_pair_idx" ON "connector_evidenced_pairs" USING btree ("connector_product_id","product_a_id","product_b_id");--> statement-breakpoint
CREATE INDEX "connector_evidenced_pairs_product_a_idx" ON "connector_evidenced_pairs" USING btree ("product_a_id");--> statement-breakpoint
CREATE INDEX "connector_evidenced_pairs_product_b_idx" ON "connector_evidenced_pairs" USING btree ("product_b_id");--> statement-breakpoint
CREATE INDEX "connector_evidenced_pairs_connector_idx" ON "connector_evidenced_pairs" USING btree ("connector_product_id");--> statement-breakpoint
CREATE INDEX "connector_evidenced_pairs_built_by_idx" ON "connector_evidenced_pairs" USING btree ("built_by_vendor_id") WHERE "built_by_vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_pairs_pair_idx" ON "connector_pairs" USING btree ("catalog_id","stub_a_id","stub_b_id");--> statement-breakpoint
CREATE INDEX "connector_pairs_stub_b_idx" ON "connector_pairs" USING btree ("stub_b_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_stub_mappings_pair_idx" ON "connector_stub_mappings" USING btree ("stub_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_stub_mappings_decision_idx" ON "connector_stub_mappings" USING btree ("stub_id") WHERE "status" IN ('out_of_scope', 'no_record', 'ambiguous_parked');--> statement-breakpoint
CREATE INDEX "connector_stub_mappings_product_idx" ON "connector_stub_mappings" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "connector_stub_mappings_status_idx" ON "connector_stub_mappings" USING btree ("catalog_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_stubs_catalog_slug_idx" ON "connector_stubs" USING btree ("catalog_id","slug");--> statement-breakpoint
CREATE INDEX "connector_stubs_label_idx" ON "connector_stubs" USING btree ("label");--> statement-breakpoint
CREATE INDEX "dmca_notices_account_kind_idx" ON "dmca_notices" USING btree ("account_id","kind") WHERE "account_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dmca_notices_notice_id_idx" ON "dmca_notices" USING btree ("notice_id");--> statement-breakpoint
CREATE INDEX "dmca_notices_received_at_idx" ON "dmca_notices" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_opt_outs_email_key" ON "email_opt_outs" USING btree ("email");--> statement-breakpoint
CREATE INDEX "feedback_created_at_idx" ON "feedback" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "field_hides_active_key" ON "field_hides" USING btree ("entity_type","entity_id","field") WHERE "cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "field_hides_vendor_idx" ON "field_hides" USING btree ("vendor_id","set_at") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "field_overrides_active_key" ON "field_overrides" USING btree ("entity_type","entity_id","field") WHERE "lifted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "field_overrides_entity_idx" ON "field_overrides" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "field_overrides_vendor_idx" ON "field_overrides" USING btree ("vendor_id","set_at") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_recrawl_queue_url_idx" ON "gsc_recrawl_queue" USING btree ("url");--> statement-breakpoint
CREATE INDEX "gsc_recrawl_queue_priority_queued_at_idx" ON "gsc_recrawl_queue" USING btree ("priority","queued_at");--> statement-breakpoint
CREATE INDEX "gsc_recrawl_queue_inspected_at_idx" ON "gsc_recrawl_queue" USING btree ("inspected_at");--> statement-breakpoint
CREATE UNIQUE INDEX "indexnow_queue_url_idx" ON "indexnow_queue" USING btree ("url");--> statement-breakpoint
CREATE INDEX "indexnow_queue_queued_at_idx" ON "indexnow_queue" USING btree ("queued_at");--> statement-breakpoint
CREATE INDEX "indexnow_queue_priority_queued_at_idx" ON "indexnow_queue" USING btree ("priority","queued_at");--> statement-breakpoint
CREATE INDEX "integration_endpoint_moves_from_idx" ON "integration_endpoint_moves" USING btree ("from_product_a_slug","from_product_b_slug");--> statement-breakpoint
CREATE INDEX "integration_field_challenges_protest_idx" ON "integration_field_challenges" USING btree ("protest_status","protested_at") WHERE "protest_status" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_field_challenges_open_key" ON "integration_field_challenges" USING btree ("integration_id","field","submitter_vendor_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_field_challenges_open_evidenced_key" ON "integration_field_challenges" USING btree ("evidenced_pair_id","field","submitter_vendor_id") WHERE "status" = 'open' AND "evidenced_pair_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_field_challenges_owner_idx" ON "integration_field_challenges" USING btree ("owner_vendor_id","status");--> statement-breakpoint
CREATE INDEX "integration_field_challenges_queue_idx" ON "integration_field_challenges" USING btree ("routed_to","status","created_at");--> statement-breakpoint
CREATE INDEX "integration_field_challenges_submitter_idx" ON "integration_field_challenges" USING btree ("submitter_vendor_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_move_requests_open_key" ON "integration_move_requests" USING btree ("vendor_id","integration_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "integration_move_requests_integration_idx" ON "integration_move_requests" USING btree ("integration_id","status");--> statement-breakpoint
CREATE INDEX "integration_move_requests_vendor_created_idx" ON "integration_move_requests" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE INDEX "integration_move_requests_status_created_idx" ON "integration_move_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_vendor_links_side_kind_key" ON "integration_vendor_links" USING btree ("integration_id","product_id","kind");--> statement-breakpoint
CREATE INDEX "integrations_source_idx" ON "integrations" USING btree ("source_product_id");--> statement-breakpoint
CREATE INDEX "integrations_target_idx" ON "integrations" USING btree ("target_product_id");--> statement-breakpoint
CREATE INDEX "integrations_mechanism_kind_idx" ON "integrations" USING btree ("mechanism_kind");--> statement-breakpoint
CREATE INDEX "integrations_updated_at_idx" ON "integrations" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "integrations_built_by_idx" ON "integrations" USING btree ("built_by_vendor_id") WHERE "built_by_vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integrations_powered_by_idx" ON "integrations" USING btree ("powered_by_product_id") WHERE "powered_by_product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "job_runs_job_started_at_idx" ON "job_runs" USING btree ("job","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "legal_notice_deliveries_version_vendor_key" ON "legal_notice_deliveries" USING btree ("legal_version_id","vendor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "legal_notice_reader_deliveries_version_profile_key" ON "legal_notice_reader_deliveries" USING btree ("legal_version_id","profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "legal_versions_document_version_key" ON "legal_versions" USING btree ("document","version");--> statement-breakpoint
CREATE INDEX "license_grants_status_ends_idx" ON "license_grants" USING btree ("status","ends_at");--> statement-breakpoint
CREATE INDEX "license_grants_account_idx" ON "license_grants" USING btree ("billing_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "license_release_requests_open_license_key" ON "license_release_requests" USING btree ("license_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "license_release_requests_status_created_idx" ON "license_release_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "license_release_requests_vendor_created_idx" ON "license_release_requests" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE INDEX "licenses_account_idx" ON "licenses" USING btree ("billing_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "licenses_live_product_idx" ON "licenses" USING btree ("assigned_product_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "licenses_ends_idx" ON "licenses" USING btree ("ends_at") WHERE "ended_at" IS NULL AND "ends_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "licenses_stripe_subscription_idx" ON "licenses" USING btree ("stripe_subscription_id") WHERE "stripe_subscription_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "listing_hides_entity_idx" ON "listing_hides" USING btree ("entity_type","entity_id","set_at");--> statement-breakpoint
CREATE INDEX "listing_hides_parent_idx" ON "listing_hides" USING btree ("parent_id") WHERE "parent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "listing_requests_status_created_idx" ON "listing_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "litigation_holds_open_global_idx" ON "litigation_holds" USING btree ("scope") WHERE "released_at" IS NULL AND "scope" = 'global';--> statement-breakpoint
CREATE UNIQUE INDEX "litigation_holds_open_vendor_idx" ON "litigation_holds" USING btree ("vendor_id") WHERE "released_at" IS NULL AND "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "litigation_holds_placed_at_idx" ON "litigation_holds" USING btree ("placed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mailing_list_email_key" ON "mailing_list" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "mailing_list_unsubscribe_token_key" ON "mailing_list" USING btree ("unsubscribe_token");--> statement-breakpoint
CREATE INDEX "mailing_list_created_at_idx" ON "mailing_list" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "mailing_list_unsubscribed_at_idx" ON "mailing_list" USING btree ("unsubscribed_at");--> statement-breakpoint
CREATE INDEX "metrics_daily_metric_day_idx" ON "metrics_daily" USING btree ("metric","day");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_delivery_events_svix_recipient_idx" ON "notification_delivery_events" USING btree ("svix_id","recipient_hash");--> statement-breakpoint
CREATE INDEX "notification_delivery_events_message_idx" ON "notification_delivery_events" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "notification_delivery_events_recipient_idx" ON "notification_delivery_events" USING btree ("recipient_hash","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_preferences_mute_token_key" ON "notification_preferences" USING btree ("mute_token");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_preferences_marketing_mute_token_key" ON "notification_preferences" USING btree ("marketing_mute_token");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_sends_dedupe_key_idx" ON "notification_sends" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "notification_sends_recipient_idx" ON "notification_sends" USING btree ("recipient_hash","created_at");--> statement-breakpoint
CREATE INDEX "notification_sends_notification_idx" ON "notification_sends" USING btree ("notification_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_sends_provider_message_idx" ON "notification_sends" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "outbound_click_daily_product_idx" ON "outbound_click_daily" USING btree ("product_id","day") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_click_daily_vendor_idx" ON "outbound_click_daily" USING btree ("vendor_id","day") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_click_daily_pair_a_idx" ON "outbound_click_daily" USING btree ("pair_product_a_id","day") WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_click_daily_pair_b_idx" ON "outbound_click_daily" USING btree ("pair_product_b_id","day") WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_link_checks_outcome_idx" ON "outbound_link_checks" USING btree ("last_outcome","dead_streak");--> statement-breakpoint
CREATE INDEX "ownership_sync_deliveries_vendor_idx" ON "ownership_sync_deliveries" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "page_view_classifications_view_version_idx" ON "page_view_classifications" USING btree ("page_view_id","classifier_version");--> statement-breakpoint
CREATE INDEX "page_view_classifications_day_idx" ON "page_view_classifications" USING btree ("view_day","classifier_version","class");--> statement-breakpoint
CREATE INDEX "page_view_product_daily_human_idx" ON "page_view_product_daily" USING btree ("human","day");--> statement-breakpoint
CREATE INDEX "page_view_product_daily_class_idx" ON "page_view_product_daily" USING btree ("traffic_class","day");--> statement-breakpoint
CREATE INDEX "page_views_path_idx" ON "page_views" USING btree ("path","created_at");--> statement-breakpoint
CREATE INDEX "page_views_created_at_idx" ON "page_views" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "page_views_product_idx" ON "page_views" USING btree ("product_id","created_at") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "page_views_vendor_idx" ON "page_views" USING btree ("vendor_id","created_at") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "page_views_pair_a_idx" ON "page_views" USING btree ("pair_product_a_id","created_at") WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "page_views_pair_b_idx" ON "page_views" USING btree ("pair_product_b_id","created_at") WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "page_views_bot_idx" ON "page_views" USING btree ("is_bot","created_at");--> statement-breakpoint
CREATE INDEX "page_views_asn_idx" ON "page_views" USING btree ("cf_asn");--> statement-breakpoint
CREATE INDEX "page_views_operator_pair_idx" ON "page_views" USING btree ("user_agent_hash","cf_asn","created_at") WHERE "is_operator" = true;--> statement-breakpoint
CREATE INDEX "page_views_crawl_path_idx" ON "page_views" USING btree ("bot_name","concrete_path","created_at","cf_verified_bot_category") WHERE "is_bot" = true AND "concrete_path" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "page_views_dedupe_key_partial_idx" ON "page_views" USING btree ("dedupe_key") WHERE "dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "plan_change_snapshots_r2_key_due_at_idx" ON "plan_change_snapshots" USING btree ("r2_key","due_at");--> statement-breakpoint
CREATE INDEX "plan_change_snapshots_product_event_at_idx" ON "plan_change_snapshots" USING btree ("product_id","event_at");--> statement-breakpoint
CREATE INDEX "product_audiences_audience_idx" ON "product_audiences" USING btree ("audience_id");--> statement-breakpoint
CREATE INDEX "product_categories_category_idx" ON "product_categories" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "product_data_objects_data_object_idx" ON "product_data_objects" USING btree ("data_object_id");--> statement-breakpoint
CREATE INDEX "product_extensions_host_idx" ON "product_extensions" USING btree ("host_product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_extensions_module_key" ON "product_extensions" USING btree ("product_id") WHERE "kind" = 'module';--> statement-breakpoint
CREATE INDEX "product_phases_phase_idx" ON "product_phases" USING btree ("phase_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_proposals_ref_key" ON "product_proposals" USING btree ("ref");--> statement-breakpoint
CREATE INDEX "product_proposals_vendor_open_idx" ON "product_proposals" USING btree ("vendor_id","proposed_at") WHERE "decision" IS NULL;--> statement-breakpoint
CREATE INDEX "product_requests_status_created_idx" ON "product_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "product_requests_vendor_created_idx" ON "product_requests" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE INDEX "product_trades_trade_idx" ON "product_trades" USING btree ("trade_id");--> statement-breakpoint
CREATE INDEX "product_vendors_vendor_idx" ON "product_vendors" USING btree ("vendor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_versions_label_key" ON "product_versions" USING btree ("product_id","label");--> statement-breakpoint
CREATE INDEX "product_versions_order_idx" ON "product_versions" USING btree ("product_id","sort_key");--> statement-breakpoint
CREATE UNIQUE INDEX "products_slug_key" ON "products" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "products_name_idx" ON "products" USING btree ("name");--> statement-breakpoint
CREATE INDEX "products_promotion_status_idx" ON "products" USING btree ("promotion_status");--> statement-breakpoint
CREATE INDEX "products_research_status_idx" ON "products" USING btree ("research_status");--> statement-breakpoint
CREATE INDEX "products_priority_tier_idx" ON "products" USING btree ("priority_tier");--> statement-breakpoint
CREATE INDEX "products_product_role_idx" ON "products" USING btree ("product_role");--> statement-breakpoint
CREATE INDEX "products_updated_at_idx" ON "products" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "products_hidden_idx" ON "products" USING btree ("id") WHERE "hidden_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "profile_audiences_audience_idx" ON "profile_audiences" USING btree ("audience_id");--> statement-breakpoint
CREATE INDEX "profiles_role_idx" ON "profiles" USING btree ("role");--> statement-breakpoint
CREATE INDEX "profiles_vendor_idx" ON "profiles" USING btree ("vendor_id") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "profiles_banned_idx" ON "profiles" USING btree ("banned_at") WHERE "banned_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "promote_jobs_created_at_idx" ON "promote_jobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "recrawl_queue_causes_channel_url_idx" ON "recrawl_queue_causes" USING btree ("channel","url");--> statement-breakpoint
CREATE INDEX "recrawl_queue_causes_vendor_audit_idx" ON "recrawl_queue_causes" USING btree ("vendor_id","audit_log_id");--> statement-breakpoint
CREATE INDEX "recrawl_submission_causes_submission_id_idx" ON "recrawl_submission_causes" USING btree ("submission_id");--> statement-breakpoint
CREATE INDEX "recrawl_submission_causes_vendor_id_submission_id_idx" ON "recrawl_submission_causes" USING btree ("vendor_id","submission_id");--> statement-breakpoint
CREATE INDEX "recrawl_submissions_url_submitted_at_idx" ON "recrawl_submissions" USING btree ("url","submitted_at");--> statement-breakpoint
CREATE INDEX "recrawl_submissions_batch_id_idx" ON "recrawl_submissions" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "recrawl_submissions_submitted_at_idx" ON "recrawl_submissions" USING btree ("submitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "request_confirmations_token_hash_key" ON "request_confirmations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "request_confirmations_email_idx" ON "request_confirmations" USING btree ("submitter_email","created_at");--> statement-breakpoint
CREATE INDEX "request_confirmations_expires_idx" ON "request_confirmations" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "review_responses_review_vendor_key" ON "review_responses" USING btree ("review_id","vendor_id");--> statement-breakpoint
CREATE INDEX "review_responses_status_updated_idx" ON "review_responses" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "review_responses_vendor_updated_idx" ON "review_responses" USING btree ("vendor_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "review_updates_one_pending_key" ON "review_updates" USING btree ("review_id") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "review_updates_status_created_idx" ON "review_updates" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "review_updates_review_status_published_idx" ON "review_updates" USING btree ("review_id","status","published_at");--> statement-breakpoint
CREATE INDEX "reviews_product_status_idx" ON "reviews" USING btree ("product_id","status");--> statement-breakpoint
CREATE INDEX "reviews_status_created_idx" ON "reviews" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "reviews_reviewer_idx" ON "reviews" USING btree ("reviewer_id") WHERE "reviewer_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "reviews_unique_per_user_product" ON "reviews" USING btree ("product_id","reviewer_id") WHERE "reviewer_id" IS NOT NULL AND "status" <> 'archived';--> statement-breakpoint
CREATE INDEX "search_console_daily_product_idx" ON "search_console_daily" USING btree ("product_id","day") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_daily_vendor_idx" ON "search_console_daily" USING btree ("vendor_id","day") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_daily_pair_a_idx" ON "search_console_daily" USING btree ("pair_product_a_id","day") WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_daily_pair_b_idx" ON "search_console_daily" USING btree ("pair_product_b_id","day") WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_query_windows_product_idx" ON "search_console_query_windows" USING btree ("product_id","window_end") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_query_windows_vendor_idx" ON "search_console_query_windows" USING btree ("vendor_id","window_end") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_query_windows_pair_a_idx" ON "search_console_query_windows" USING btree ("pair_product_a_id","window_end") WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_query_windows_pair_b_idx" ON "search_console_query_windows" USING btree ("pair_product_b_id","window_end") WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_url_status_product_idx" ON "search_console_url_status" USING btree ("product_id") WHERE "product_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_url_status_vendor_idx" ON "search_console_url_status" USING btree ("vendor_id") WHERE "vendor_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_url_status_pair_a_idx" ON "search_console_url_status" USING btree ("pair_product_a_id") WHERE "pair_product_a_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "search_console_url_status_pair_b_idx" ON "search_console_url_status" USING btree ("pair_product_b_id") WHERE "pair_product_b_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "stack_groups_profile_idx" ON "stack_groups" USING btree ("profile_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "stack_items_profile_product_group_uq" ON "stack_items" USING btree ("profile_id","product_id","group_id") WHERE "group_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "stack_items_profile_product_nogroup_uq" ON "stack_items" USING btree ("profile_id","product_id") WHERE "group_id" IS NULL;--> statement-breakpoint
CREATE INDEX "stack_items_group_idx" ON "stack_items" USING btree ("group_id") WHERE "group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "stack_items_product_idx" ON "stack_items" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "stack_items_profile_group_idx" ON "stack_items" USING btree ("profile_id","group_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_integration_idx" ON "sync_service_pair_contests" USING btree ("integration_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_pair_idx" ON "sync_service_pair_contests" USING btree ("evidenced_pair_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_claim_idx" ON "sync_service_pair_contests" USING btree ("claim_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_submitter_idx" ON "sync_service_pair_contests" USING btree ("submitter_vendor_id","updated_at");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_owner_idx" ON "sync_service_pair_contests" USING btree ("owner_vendor_id","updated_at");--> statement-breakpoint
CREATE INDEX "sync_service_pair_contests_status_idx" ON "sync_service_pair_contests" USING btree ("status","routed_to","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_service_pair_vetoes_open_key" ON "sync_service_pair_vetoes" USING btree ("connector_product_id","product_a_id","product_b_id","vendor_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "sync_service_pair_vetoes_key_idx" ON "sync_service_pair_vetoes" USING btree ("connector_product_id","product_a_id","product_b_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_vetoes_integration_idx" ON "sync_service_pair_vetoes" USING btree ("integration_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_vetoes_pair_idx" ON "sync_service_pair_vetoes" USING btree ("evidenced_pair_id");--> statement-breakpoint
CREATE INDEX "sync_service_pair_vetoes_vendor_idx" ON "sync_service_pair_vetoes" USING btree ("vendor_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_service_veto_objections_open_key" ON "sync_service_veto_objections" USING btree ("veto_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "sync_service_veto_objections_veto_idx" ON "sync_service_veto_objections" USING btree ("veto_id","created_at");--> statement-breakpoint
CREATE INDEX "sync_service_veto_objections_status_idx" ON "sync_service_veto_objections" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "taxonomy_audiences_slug_key" ON "taxonomy_audiences" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "taxonomy_categories_slug_key" ON "taxonomy_categories" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "taxonomy_data_objects_slug_key" ON "taxonomy_data_objects" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "taxonomy_phases_slug_key" ON "taxonomy_phases" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "taxonomy_trades_slug_key" ON "taxonomy_trades" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "terms_acceptances_profile_document_version_key" ON "terms_acceptances" USING btree ("profile_id","document","version");--> statement-breakpoint
CREATE UNIQUE INDEX "translations_entity_type_entity_id_locale_field_key" ON "translations" USING btree ("entity_type","entity_id","locale","field");--> statement-breakpoint
CREATE INDEX "translations_lookup_idx" ON "translations" USING btree ("entity_type","entity_id","locale");--> statement-breakpoint
CREATE INDEX "user_activity_daily_vendor_day_idx" ON "user_activity_daily" USING btree ("vendor_id","day");--> statement-breakpoint
CREATE INDEX "user_activity_daily_day_idx" ON "user_activity_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "vendor_abuse_cost_entries_suspension_idx" ON "vendor_abuse_cost_entries" USING btree ("suspension_id");--> statement-breakpoint
CREATE INDEX "vendor_activity_daily_vendor_day_idx" ON "vendor_activity_daily" USING btree ("vendor_id","day");--> statement-breakpoint
CREATE INDEX "vendor_requests_status_idx" ON "vendor_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "vendor_requests_target_idx" ON "vendor_requests" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "vendor_requests_created_at_idx" ON "vendor_requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "vendor_requests_linear_issue_idx" ON "vendor_requests" USING btree ("linear_issue_id") WHERE "linear_issue_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_seat_invites_token_key" ON "vendor_seat_invites" USING btree ("token");--> statement-breakpoint
CREATE INDEX "vendor_seat_invites_vendor_idx" ON "vendor_seat_invites" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE INDEX "vendor_seat_invites_pending_idx" ON "vendor_seat_invites" USING btree ("vendor_id","email") WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_suspensions_open_idx" ON "vendor_suspensions" USING btree ("vendor_id") WHERE "resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "vendor_suspensions_vendor_idx" ON "vendor_suspensions" USING btree ("vendor_id","suspended_at");--> statement-breakpoint
CREATE INDEX "vendor_termination_refunds_suspension_idx" ON "vendor_termination_refunds" USING btree ("suspension_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vendors_slug_key" ON "vendors" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "vendors_company_name_idx" ON "vendors" USING btree ("company_name");--> statement-breakpoint
CREATE INDEX "vendors_promotion_status_idx" ON "vendors" USING btree ("promotion_status");--> statement-breakpoint
CREATE INDEX "vendors_verified_idx" ON "vendors" USING btree ("verified");--> statement-breakpoint
CREATE INDEX "vendors_updated_at_idx" ON "vendors" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "vendors_hidden_idx" ON "vendors" USING btree ("id") WHERE "hidden_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "workflow_instances_type_entity_idx" ON "workflow_instances" USING btree ("workflow_type","entity_id");--> statement-breakpoint
CREATE INDEX "workflow_instances_state_idx" ON "workflow_instances" USING btree ("workflow_type","current_state") WHERE "completed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "workflow_instances_linear_idx" ON "workflow_instances" USING btree ("linear_issue_id") WHERE "linear_issue_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "workflow_transitions_workflow_idx" ON "workflow_transitions" USING btree ("workflow_id","created_at");--> statement-breakpoint
-- AECI-2619 (hand-written, not generated): the batch abort function, ADR 0065 §2.3 item 3.
-- A batch guard calls it in the THEN arm of a CASE (`abortCase` in src/db/batch.ts). It
-- raises SQLSTATE AE001 with the guard's token as the message, so the SERIALIZABLE
-- transaction rolls back and `isAbortError` reads the code and the token. VOLATILE so the
-- planner never folds or pre-evaluates a call whose arguments are constants.
CREATE FUNCTION "aeci_abort"("token" text) RETURNS text
	LANGUAGE plpgsql VOLATILE
	AS $$
BEGIN
	RAISE EXCEPTION USING ERRCODE = 'AE001', MESSAGE = "token";
END;
$$;
