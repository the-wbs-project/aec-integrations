-- Local-dev catalog fixture for the Postgres app database (ADR 0016 / AECI-252, AECI-256).
-- A small PROMOTED catalog so the local app renders non-empty browse/detail/home
-- without a remote DB. NOT used in staging/production (those re-promote from
-- the review app via POST /api/promote). Idempotent: vendors/products upsert on slug,
-- integrations + join rows no-op on conflict. Taxonomy links resolve category/
-- audience/phase/trade ids by slug, so this file is independent of the
-- taxonomy.sql / trades.sql ids.
--
-- Fixed UUIDs (valid v4 shape) keep integrations/joins referentially stable.

-- ---------------------------------------------------------------------------
-- Vendors (promoted)
-- ---------------------------------------------------------------------------
INSERT INTO "vendors" ("id","slug","company_name","description","website","headquarters","verified","promotion_status","created_at","updated_at") VALUES
  ('a0000000-0000-4000-8000-000000000001','autodesk','Autodesk','Design and make software for AEC, manufacturing, and media.','https://www.autodesk.com','San Francisco, CA, USA',true,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('a0000000-0000-4000-8000-000000000002','procore','Procore Technologies','Cloud-based construction management platform.','https://www.procore.com','Carpinteria, CA, USA',true,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  -- bluebeam is deliberately verified = 0: its license below is ended (revoked),
  -- and `verified` is a MIRROR of a live license
  -- (§2.1). Seeding it as 1 would make `license_mirror_drift` flag the local DB.
  ('a0000000-0000-4000-8000-000000000003','bluebeam','Bluebeam','PDF markup and collaboration for design and construction.','https://www.bluebeam.com','Pasadena, CA, USA',false,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  -- Trade-specific vendors (AECI-544). Needed so the local catalog exercises the
  -- fourth facet at all: none of the five products above may carry a trade tag.
  -- trimble is verified = 1, so it must carry a live license below. Otherwise
  -- `license_mirror_drift` flags it.
  ('a0000000-0000-4000-8000-000000000004','trimble','Trimble','Estimating, fabrication, and field software for specialty contractors.','https://www.trimble.com','Westminster, CO, USA',true,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('a0000000-0000-4000-8000-000000000005','mccormick-systems','McCormick Systems','Estimating software for electrical and plumbing contractors.','https://www.mccormicksys.com','Chandler, AZ, USA',false,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('a0000000-0000-4000-8000-000000000006','conest','ConEst Software Systems','Electrical estimating and project management software.','https://www.conest.com','Manchester, NH, USA',false,'promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("slug") DO UPDATE SET
  "company_name" = excluded."company_name",
  "description" = excluded."description",
  -- `verified` MUST be refreshed here (AECI-609). Without it, re-seeding an existing
  -- local database leaves bluebeam at its old `verified = 1` while the license upsert
  -- below ends its license: mirror drift that only reproduces for developers with a
  -- pre-existing DB, and surfaces as an unrelated-looking data-quality error.
  "verified" = excluded."verified",
  "promotion_status" = excluded."promotion_status",
  "updated_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE ("vendors"."company_name", "vendors"."description", "vendors"."verified", "vendors"."promotion_status") IS DISTINCT FROM (excluded."company_name", excluded."description", excluded."verified", excluded."promotion_status");

-- ---------------------------------------------------------------------------
-- Billing accounts (AECI-1353 / VENDOR_SIGNUP_PROCESS.md §5 E1)
-- ---------------------------------------------------------------------------
-- One per vendor with a license below (and so every vendor the local seat scripts
-- seat: `db:grant-vendor:local` defaults to autodesk). Idempotent: a vendor that
-- already has an account (made by a local claim approval, with a random id) keeps
-- it, and the licenses below find it by vendor, not by these ids. `created_by` is
-- NULL because db:seed:local runs catalog.sql BEFORE auth-fixtures.sql, so no
-- `profiles` row exists yet.
INSERT INTO "billing_accounts" ("id","vendor_id","name","billing_email","created_by","created_at","updated_at") VALUES
  ('ba000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-000000000001','Autodesk',NULL,NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ba000000-0000-4000-8000-000000000002','a0000000-0000-4000-8000-000000000002','Procore Technologies',NULL,NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ba000000-0000-4000-8000-000000000003','a0000000-0000-4000-8000-000000000003','Bluebeam',NULL,NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ba000000-0000-4000-8000-000000000004','a0000000-0000-4000-8000-000000000004','Trimble',NULL,NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Products (promoted)
-- ---------------------------------------------------------------------------
INSERT INTO "products" ("id","slug","name","description","website","product_role","integration_count","review_count","research_status","promotion_status","created_at","updated_at") VALUES
  ('b0000000-0000-4000-8000-000000000001','revit','Revit','BIM authoring for architecture, structure, and MEP.','https://www.autodesk.com/products/revit','application',2,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000002','autocad','AutoCAD','2D and 3D CAD drafting and documentation.','https://www.autodesk.com/products/autocad','application',0,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000003','navisworks','Navisworks','3D model review and clash detection / coordination.','https://www.autodesk.com/products/navisworks','application',1,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000004','procore','Procore','Construction project, quality, and financials management.','https://www.procore.com','application',2,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000005','bluebeam-revu','Bluebeam Revu','PDF-based takeoff, markup, and collaboration.','https://www.bluebeam.com/solutions/revu','application',1,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  -- Trade-specific products (AECI-544) — see the product_trades block at the
  -- foot of this file for which trades they carry and why.
  ('b0000000-0000-4000-8000-000000000006','trimble-accubid-classic','Trimble Accubid Classic','Electrical estimating with prebuilt electrical assemblies and live material pricing.','https://www.trimble.com','application',0,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000007','mccormick-estimating','McCormick Estimating','Electrical and plumbing estimating with trade-specific assemblies and takeoff.','https://www.mccormicksys.com','application',0,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000008','conest-intellibid','ConEst IntelliBid','Electrical estimating and bid management for electrical contractors.','https://www.conest.com','application',0,0,'done','promoted', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("slug") DO UPDATE SET
  "name" = excluded."name",
  "description" = excluded."description",
  "integration_count" = excluded."integration_count",
  "promotion_status" = excluded."promotion_status",
  "updated_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE ("products"."name", "products"."description", "products"."integration_count", "products"."promotion_status") IS DISTINCT FROM (excluded."name", excluded."description", excluded."integration_count", excluded."promotion_status");

-- Summaries (AECI-2198): the one-line hero line. Set on a few rows so the
-- local hero shows both states; the rest stay NULL and fall back to the clamped
-- first paragraph of `description`. At most 155 characters, single line.
UPDATE "products" SET "summary" = 'BIM authoring for architects and engineers, with model-based documentation and coordination.'
  WHERE "slug" = 'revit';
UPDATE "products" SET "summary" = 'One platform for construction project management, quality and safety, and financials.'
  WHERE "slug" = 'procore';
UPDATE "products" SET "summary" = 'Electrical estimating with prebuilt assemblies and live material pricing.'
  WHERE "slug" = 'trimble-accubid-classic';

-- ---------------------------------------------------------------------------
-- Product ↔ Vendor (primary)
-- ---------------------------------------------------------------------------
INSERT INTO "product_vendors" ("product_id","vendor_id","is_primary","created_at") VALUES
  ('b0000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-000000000001',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000002','a0000000-0000-4000-8000-000000000001',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000003','a0000000-0000-4000-8000-000000000001',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000004','a0000000-0000-4000-8000-000000000002',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000005','a0000000-0000-4000-8000-000000000003',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000006','a0000000-0000-4000-8000-000000000004',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000007','a0000000-0000-4000-8000-000000000005',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('b0000000-0000-4000-8000-000000000008','a0000000-0000-4000-8000-000000000006',true, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Licenses (AECI-1353 / VENDOR_SIGNUP_PROCESS.md §5 E1)
-- ---------------------------------------------------------------------------
-- `vendors.verified` mirrors a live license, so these MUST agree with the `verified`
-- values above or `license_mirror_drift` flags the local DB. Three deliberate
-- states, so every plan feature has something local to work against:
--   * near-expiry active: autodesk, one license per owned product (three), ending
--     in 20 days, so the license expiry cron has a local bite.
--   * far-future active: procore, trimble (and the …061 fixture vendor in
--     phase2-fixtures). trimble is here because AECI-544 seeded it verified = 1
--     for the trades facet, and every verified vendor needs a live license.
--   * revoked: bluebeam, ended 35 days ago with `end_reason = 'revoked'`. It keeps
--     its product (decision 14, the hand-back), so the downgraded read-only
--     dashboard is demoable without hand-editing the database. Its vendor is verified = 0.
-- Every license is `invoice` with a SEED-000N `reference`. `granted_by` is NULL:
-- no `profiles` row exists yet.
--
-- As built (AECI-1358, 2026-10-17): these dates and references used to be read
-- from the seeded entitlement rows. That table is retired, so the values are
-- inline now, the same values those rows held.
--
-- Idempotent on the license id: a re-seed refreshes the term. A license the local
-- app already put on one of these products under another id makes the insert a
-- no-op (the trailing DO NOTHING), never an error.
INSERT INTO "licenses"
  ("id","billing_account_id","source","starts_at","ends_at","ended_at","end_reason","reference","assigned_product_id","assigned_at","created_at","updated_at") VALUES
  ('ac000000-0000-4000-8000-000000000001',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000001'),'invoice',to_char((now() AT TIME ZONE 'UTC') + interval '-345 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+20 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'SEED-0001','b0000000-0000-4000-8000-000000000001',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ac000000-0000-4000-8000-000000000002',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000001'),'invoice',to_char((now() AT TIME ZONE 'UTC') + interval '-345 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+20 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'SEED-0001','b0000000-0000-4000-8000-000000000002',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ac000000-0000-4000-8000-000000000003',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000001'),'invoice',to_char((now() AT TIME ZONE 'UTC') + interval '-345 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+20 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'SEED-0001','b0000000-0000-4000-8000-000000000003',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ac000000-0000-4000-8000-000000000004',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000002'),'invoice',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+10 years', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'SEED-0002','b0000000-0000-4000-8000-000000000004',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ac000000-0000-4000-8000-000000000005',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000003'),'invoice',to_char((now() AT TIME ZONE 'UTC') + interval '-400 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '-35 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '-35 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'revoked','SEED-0003','b0000000-0000-4000-8000-000000000005',to_char((now() AT TIME ZONE 'UTC') + interval '-400 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('ac000000-0000-4000-8000-000000000006',(SELECT "id" FROM "billing_accounts" WHERE "vendor_id" = 'a0000000-0000-4000-8000-000000000004'),'invoice',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '+10 years', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL,'SEED-0004','b0000000-0000-4000-8000-000000000006',to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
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
-- Integrations (both endpoints promoted → publicly visible)
-- ---------------------------------------------------------------------------
INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","mechanism_kind","mechanism_name","direction","created_at","updated_at") VALUES
  ('c0000000-0000-4000-8000-000000000001','Revit ↔ Navisworks','b0000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-000000000003','native','Model export','both', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('c0000000-0000-4000-8000-000000000002','Revit → Procore','b0000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-000000000004','marketplace-app','Procore + Autodesk Construction Cloud','a_to_b', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('c0000000-0000-4000-8000-000000000003','Procore ↔ Bluebeam Revu','b0000000-0000-4000-8000-000000000004','b0000000-0000-4000-8000-000000000005','api','REST API','both', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("id") DO NOTHING;

-- ---------------------------------------------------------------------------
-- Product ↔ taxonomy (resolve ids by slug — independent of taxonomy.sql ids)
-- ---------------------------------------------------------------------------
INSERT INTO "product_categories" ("product_id","category_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000001', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('bim-authoring','design-visualization')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000002', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('bim-authoring','design-visualization')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000003', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('bim-coordination')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000004', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('construction-management','project-management')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000005', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('document-management','punch-list-qa-qc')
ON CONFLICT DO NOTHING;

-- Trade-specific products (AECI-544) go in their own statements: SQLite capped
-- the number of terms in a compound SELECT when this file ran on D1, and the chains above
-- were at it.
INSERT INTO "product_categories" ("product_id","category_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000006', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('estimating-takeoff')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000007', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('estimating-takeoff')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000008', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_categories" WHERE "slug" IN ('estimating-takeoff','bid-management')
ON CONFLICT DO NOTHING;

INSERT INTO "product_audiences" ("product_id","audience_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000001', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('architecture','structural-engineering','bim-manager')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000003', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('bim-coordinator','general-contracting')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000004', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('construction-management','project-manager','general-contracting')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000005', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('general-contracting','estimator')
ON CONFLICT DO NOTHING;

INSERT INTO "product_audiences" ("product_id","audience_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000006', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('specialty-contracting','estimator')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000007', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('specialty-contracting','estimator')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000008', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_audiences" WHERE "slug" IN ('specialty-contracting','estimator')
ON CONFLICT DO NOTHING;

INSERT INTO "product_phases" ("product_id","phase_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000001', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('design','pre-construction')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000003', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('design','pre-construction')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000004', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('construction','closeout-operations')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000005', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('construction')
ON CONFLICT DO NOTHING;

INSERT INTO "product_phases" ("product_id","phase_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000006', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('pre-construction')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000007', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('pre-construction')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000008', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_phases" WHERE "slug" IN ('pre-construction')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Product ↔ trades (AECI-544). The fourth facet is SPARSE BY DESIGN: a product
-- is tagged only when it has trade-specific value — trade assemblies, cost
-- databases, templates, takeoff logic, or integrations (TRADES_VOCABULARY.md
-- §1.1). Horizontal platforms get NO trade tags, which is why Revit, AutoCAD,
-- Navisworks, Procore, and Bluebeam Revu are absent below. Copying this block
-- for a general-purpose tool would be a tagging error, not a fixture shortcut.
--
-- Both tagged terms clear the publication floor (`TRADE_PUBLISH_MIN_PRODUCTS = 1`,
-- §6), and their different depths are what makes the gate testable:
--   electrical → 3 products → PUBLISHED  (listed on /trades, offered in nav)
--   plumbing   → 1 product  → PUBLISHED  — the single-item page the floor of 1
--                                          deliberately admits; do not pad it
-- The UNPUBLISHED side of the gate is any of the other 32 seeded trades, which
-- carry no products at all — that is what `e2e/meta.spec.ts` picks up when it
-- looks for a term below the floor, so it needs no tagged term to stay thin.
-- ---------------------------------------------------------------------------
INSERT INTO "product_trades" ("product_id","trade_id","created_at")
  SELECT 'b0000000-0000-4000-8000-000000000006', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_trades" WHERE "slug" IN ('electrical')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000007', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_trades" WHERE "slug" IN ('electrical','plumbing')
  UNION ALL SELECT 'b0000000-0000-4000-8000-000000000008', id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "taxonomy_trades" WHERE "slug" IN ('electrical')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Public field captions (AECI-1614): one record per form, so each renders locally.
-- ---------------------------------------------------------------------------
-- `updated`: Revit holds a live license (SEED-0001), so its groups read "updated".
-- `until`: Bluebeam Revu's only license was revoked 35 days ago, so its Managed-only
-- groups read "until" with that license's `ended_at`, and its description stays
-- "updated". `managed_ended_at` and `plan_ended_at` mirror the license rows above, or
-- `plan_end_mirror_drift` flags the local DB. The dates use `ended_at`, not a clock.
-- Neither product sets `maintained_by = 'vendor'`: Autodesk and Bluebeam are not owned
-- here, so `maintained_by_without_owner` would flag them (AECI-1908). The captions read
-- the edit stamps, not the marker.
UPDATE "products" SET
  "description_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-12 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "profile_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-12 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "managed_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-12 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE "id" = 'b0000000-0000-4000-8000-000000000001';

UPDATE "products" SET
  "description_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-90 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "managed_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-90 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "usefulness_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-90 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "usefulness" = '{"audiences":[],"phases":[{"slug":"construction","name":"Construction","points":["Markups stay with the drawing set on site."]}]}',
  "usefulness_source" = 'vendor',
  "managed_ended_at" = (SELECT "ended_at" FROM "licenses" WHERE "id" = 'ac000000-0000-4000-8000-000000000005')
WHERE "id" = 'b0000000-0000-4000-8000-000000000005';

UPDATE "vendors" SET
  "plan_ended_at" = (SELECT "ended_at" FROM "licenses" WHERE "id" = 'ac000000-0000-4000-8000-000000000005')
WHERE "id" = 'a0000000-0000-4000-8000-000000000003';

-- A claimed row that reads "updated" on Revit's and Navisworks's pages and their pair page.
UPDATE "integrations" SET
  "built_by_vendor_id" = 'a0000000-0000-4000-8000-000000000001',
  "claimed_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-30 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "vendor_edited_at" = to_char((now() AT TIME ZONE 'UTC') + interval '-12 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  "maintained_by" = 'vendor'
WHERE "id" = 'c0000000-0000-4000-8000-000000000001';

-- Corrected: a lock with a source on Bluebeam Revu's website, and a lifted correction on
-- Revit's website, which keeps its caption because the value is still live (ADR 0039).
-- `value` is JSON, so each URL is a JSON string, read from the column it corrected.
INSERT INTO "field_overrides"
  ("id","entity_type","entity_id","field","value","source_url","reason","vendor_id","set_at","lifted_at","lift_reason") VALUES
  ('ad000000-0000-4000-8000-000000000001','product','b0000000-0000-4000-8000-000000000005','website',
    (SELECT to_jsonb("website") FROM "products" WHERE "id" = 'b0000000-0000-4000-8000-000000000005'),
    'https://www.bluebeam.com/company/','The link on file pointed at a retired page.','a0000000-0000-4000-8000-000000000003',
    to_char((now() AT TIME ZONE 'UTC') + interval '-20 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),NULL,NULL),
  ('ad000000-0000-4000-8000-000000000002','product','b0000000-0000-4000-8000-000000000001','website',
    (SELECT to_jsonb("website") FROM "products" WHERE "id" = 'b0000000-0000-4000-8000-000000000001'),
    NULL,'The link on file pointed at a retired page.','a0000000-0000-4000-8000-000000000001',
    to_char((now() AT TIME ZONE 'UTC') + interval '-40 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '-10 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'The vendor confirmed the page.'),
  -- AECI-1628: a removal recorded without a lock (born lifted, `record-only`). Bluebeam
  -- Revu's API docs link is empty, so its page reads "Removed by AEC Integrations".
  ('ad000000-0000-4000-8000-000000000003','product','b0000000-0000-4000-8000-000000000005','api_docs_url',
    'null','https://www.bluebeam.com/company/','The API docs page was retired.','a0000000-0000-4000-8000-000000000003',
    to_char((now() AT TIME ZONE 'UTC') + interval '-5 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char((now() AT TIME ZONE 'UTC') + interval '-5 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'record-only')
ON CONFLICT ("id") DO UPDATE SET "value" = excluded."value"
  WHERE "field_overrides"."value" IS DISTINCT FROM excluded."value";
