-- =============================================================================
-- Phase 2 CI fixtures for the Postgres app database (AECI-65 harness) — the sole, authoritative
-- fixture seed. (Originally the SQLite port of a Supabase fixtures file, which was
-- retired in AECI-268 once the API Worker reads D1, not Supabase — ADR 0016 /
-- AECI-248→257.) Deterministic detail/browse content so the axe + Lighthouse
-- harness has stable, indexable pages to measure.
--
-- WHY a separate file (not catalog.sql)
--   catalog.sql is a small REPRESENTATIVE local catalog. These are SYNTHETIC CI
--   fixtures with STABLE identities pinned by .lighthouserc.cjs and
--   apps/web/e2e/phase2-a11y.spec.ts — keeping them apart means catalog churn
--   never moves a Lighthouse/e2e target, and the harness fixtures stay obvious.
--   Seeded after catalog.sql via `db:seed:local`, so local dev + every CI job
--   that boots `dev:bound` (Lighthouse, e2e) gets them on the LOCAL database.
--
--   ⚠️  TEST FIXTURES — dev / CI ONLY. Like catalog.sql, this never runs in
--   staging/production (those re-promote from the review app via POST /api/promote).
--
-- CONTRACT
--   * Idempotent: vendors/products upsert on slug, integration + join rows
--     no-op on conflict — same posture as catalog.sql.
--   * promotion_status = 'promoted' EXPLICITLY (publicly visible).
--   * A valid integration needs two DISTINCT products (DB CHECK
--     source_product_id <> target_product_id) → a primary application +
--     a connector target.
--   * Logo URLs left NULL so CI stays hermetic (no external image fetch
--     distorting LCP); the logo component renders the initial-letter fallback.
--   * Taxonomy links resolve term ids by slug (independent of taxonomy.sql ids).
--
-- STABLE IDENTITIES (referenced by .lighthouserc.cjs + e2e/phase2-a11y.spec.ts)
--   product slug   fixture-procore                          (primary, application)
--   product slug   fixture-acme-connector                   (integration target)
--   vendor slug    fixture-procore-technologies
--   integration id 00000000-0000-4000-8000-000000000065     (detail URL key)
--   taxonomy       project-management / general-contracting / construction
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Vendor (1) — promoted, verified.
-- ---------------------------------------------------------------------------
INSERT INTO "vendors" ("id","slug","company_name","description","website","headquarters","founded_year","verified","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000061','fixture-procore-technologies','Fixture Procore Technologies','Fixture vendor used by the AECI-65 axe + Lighthouse CI harness. A mid-sized construction-software company with a verified profile and a handful of products and integrations so the vendor detail page renders a realistic amount of content.','https://example.com/fixture-procore-technologies','Carpinteria, CA',2002,true,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("slug") DO UPDATE SET
  "company_name" = excluded."company_name",
  "description" = excluded."description",
  "website" = excluded."website",
  "headquarters" = excluded."headquarters",
  "founded_year" = excluded."founded_year",
  "verified" = excluded."verified",
  "promotion_status" = excluded."promotion_status",
  "updated_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE ("vendors"."company_name", "vendors"."description", "vendors"."website", "vendors"."headquarters", "vendors"."founded_year", "vendors"."verified", "vendors"."promotion_status") IS DISTINCT FROM (excluded."company_name", excluded."description", excluded."website", excluded."headquarters", excluded."founded_year", excluded."verified", excluded."promotion_status");

-- ---------------------------------------------------------------------------
-- Products (2) — a primary application + a connector for the integration target.
-- integration_count = 1 (each participates in the single fixture integration).
-- The primary product carries a `usefulness` blob (AECI-173) so the detail page's
-- "How teams use it" section renders live in the e2e populated-state test; the
-- connector keeps NULL usefulness so it stays a real null-path page.
-- ---------------------------------------------------------------------------
INSERT INTO "products" ("id","slug","name","description","website","product_role","integration_count","review_count","research_status","promotion_status","usefulness","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000062','fixture-procore','Fixture Procore','Fixture product used by the AECI-65 axe + Lighthouse CI harness. A construction-management application with a description, vendor, taxonomy tags (category / audience / phase), and one integration — enough content for the product detail page to be a meaningful accessibility and performance target without being unrealistically large.','https://example.com/fixture-procore','application',1,0,'done','promoted','{"audiences":[{"slug":"general-contracting","name":"General Contracting","points":["Track RFIs and submittals across every job so nothing slips between trades.","Give superintendents one daily-log workflow instead of paper and spreadsheets."]}],"phases":[{"slug":"construction","name":"Construction","points":["Keep field and office on one schedule of record during active construction."]}]}', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('00000000-0000-4000-8000-000000000063','fixture-acme-connector','Fixture Acme Connector','Fixture connector product used as the target endpoint of the AECI-65 fixture integration, so the integration detail page has a valid distinct source → target pair to render.','https://example.com/fixture-acme-connector','connector',1,0,'done','promoted',NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("slug") DO UPDATE SET
  "name" = excluded."name",
  "description" = excluded."description",
  "website" = excluded."website",
  "product_role" = excluded."product_role",
  "integration_count" = excluded."integration_count",
  "research_status" = excluded."research_status",
  "promotion_status" = excluded."promotion_status",
  "usefulness" = excluded."usefulness",
  "updated_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE ("products"."name", "products"."description", "products"."website", "products"."product_role", "products"."integration_count", "products"."research_status", "products"."promotion_status", "products"."usefulness") IS DISTINCT FROM (excluded."name", excluded."description", excluded."website", excluded."product_role", excluded."integration_count", excluded."research_status", excluded."promotion_status", excluded."usefulness");

-- ---------------------------------------------------------------------------
-- Primary product → vendor link (is_primary).
-- ---------------------------------------------------------------------------
INSERT INTO "product_vendors" ("product_id","vendor_id","is_primary","created_at") VALUES
  ('00000000-0000-4000-8000-000000000062','00000000-0000-4000-8000-000000000061',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Billing account + license (AECI-1353 / VENDOR_SIGNUP_PROCESS.md §5 E1).
-- FAR-FUTURE ACTIVE, and it must STAY that way.
--
-- This vendor is the /vendor e2e persona's anchor (auth-fixtures.sql seats a
-- `vendor_admin` on it), so anything other than a live license 403s every
-- `/api/vendor/*` write and breaks `vendor-dashboard.spec.ts`. The `verified = 1`
-- above is the MIRROR of this license: change one and you must change the other, or
-- `license_mirror_drift` flags it. The vendor owns one product, so one license,
-- assigned to it: `invoice`, reference FIXTURE-0001, starting now and ending in
-- ten years.
--
-- As built (AECI-1358, 2026-10-17): the dates and reference used to be read from the
-- seeded entitlement row. That table is retired, so the values are inline now, the
-- same values that row held.
--
-- Idempotent: the account no-ops on its vendor, the license refreshes its term on
-- its id, and a license the local app already put on the product makes the insert a
-- no-op. `created_by` / `granted_by` are NULL: this file runs before
-- auth-fixtures.sql, so no `profiles` row exists yet.
-- ---------------------------------------------------------------------------
INSERT INTO "billing_accounts" ("id","vendor_id","name","billing_email","created_by","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000061','Fixture Procore Technologies',NULL,NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT DO NOTHING;

INSERT INTO "licenses"
  ("id","billing_account_id","source","starts_at","ends_at","ended_at","end_reason","reference","assigned_product_id","assigned_at","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000082',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = '00000000-0000-4000-8000-000000000061'),'invoice',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+10 years', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'FIXTURE-0001','00000000-0000-4000-8000-000000000062',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("id") DO UPDATE SET
  "source" = excluded."source",
  "starts_at" = excluded."starts_at",
  "ends_at" = excluded."ends_at",
  "ended_at" = excluded."ended_at",
  "end_reason" = excluded."end_reason",
  "reference" = excluded."reference",
  "updated_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE ("licenses"."source", "licenses"."starts_at", "licenses"."ends_at", "licenses"."ended_at", "licenses"."end_reason", "licenses"."reference") IS DISTINCT FROM (excluded."source", excluded."starts_at", excluded."ends_at", excluded."ended_at", excluded."end_reason", excluded."reference")
;

-- ---------------------------------------------------------------------------
-- Taxonomy links — primary product tagged with one existing term per facet, so
-- the category / audience / phase BROWSE pages each render a product card. The
-- SELECT form no-ops if a referenced term is missing (taxonomy not yet seeded).
-- ---------------------------------------------------------------------------
INSERT INTO "product_categories" ("product_id","category_id","created_at")
  SELECT '00000000-0000-4000-8000-000000000062', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" = 'project-management'
ON CONFLICT DO NOTHING;

INSERT INTO "product_audiences" ("product_id","audience_id","created_at")
  SELECT '00000000-0000-4000-8000-000000000062', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" = 'general-contracting'
ON CONFLICT DO NOTHING;

INSERT INTO "product_phases" ("product_id","phase_id","created_at")
  SELECT '00000000-0000-4000-8000-000000000062', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" = 'construction'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Integration (1) — pinned id (the detail-page URL key). Both endpoints are
-- promoted; built_by resolves to the fixture vendor. Fixed FK ids (seeded above).
-- ---------------------------------------------------------------------------
INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","mechanism_kind","mechanism_name","direction","built_by_vendor_id","description","listing_url","docs_url","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000065','Fixture Procore ↔ Acme Connector','00000000-0000-4000-8000-000000000062','00000000-0000-4000-8000-000000000063','native','Native integration','both','00000000-0000-4000-8000-000000000061','Fixture integration used by the AECI-65 axe + Lighthouse CI harness. A native, bidirectional integration between two fixture products with a built-by vendor, mechanism, and description, so the integration detail page renders a realistic amount of content.','https://example.com/fixture-integration/listing','https://example.com/fixture-integration/docs', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("id") DO NOTHING;

-- ---------------------------------------------------------------------------
-- AECI-606 — one AECi-seeded claim on the fixture integration, so the vendor
-- dashboard's Integrations tab has a real lane to render and `vendor-dashboard.spec.ts`
-- has something to affirm/clear against.
--
-- Without this the tab is correct but empty: `phase2-fixtures.sql` seeds integration
-- `...065` (source = the vendor persona's owned product `...062`), and promote has never
-- run locally, so `claims` is empty in every fresh database. The e2e round-trip would then have
-- nothing to PUT against.
--
-- Direction `a_to_b` is relative to the integration row's own endpoints; the vendor owns
-- endpoint A, so the tab frames it as OUTBOUND. `data_object_id` is the deterministic
-- UUIDv5 for `rfis` from `data-objects.sql`, which runs earlier in `db:seed:local`.
-- The `aeci` attestation is what promote would have written: it leaves the claim on
-- `unverified` (an AECi seed is not a vendor voter), so a vendor affirming it moves it to
-- `single_source` — the state change the e2e asserts.
-- ---------------------------------------------------------------------------
INSERT INTO "claims" ("id","integration_id","data_object_id","direction","origin","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000066','00000000-0000-4000-8000-000000000065','2d14be8b-4d2a-55f9-8d45-c1092a5302af','a_to_b','aeci', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "attestations" ("id","claim_id","source","asserted","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000000067','00000000-0000-4000-8000-000000000066','aeci',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("id") DO NOTHING;
