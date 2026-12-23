-- =============================================================================
-- Outbound click fixtures (AECI-940, VENDOR_PERFORMANCE_SPEC.md §3.8,
-- DATABASE_SCHEMA.md §9.25 and §9.26).
--
-- WHY
--   outbound_click_daily and its ledger are filled only by the daily PostHog export
--   (.github/workflows/outbound-clicks-export.yml), which never runs locally. These
--   rows let the Performance page show its clicks card and columns on a local tier.
--
--   ⚠️  TEST FIXTURES — dev / CI only. Never staging or production. Every figure
--   below is invented.
--
--   Opt-in (`pnpm db:seed:outbound-clicks:local`), not part of `db:seed:local`: the
--   days are relative to today, and the default seed stays free of rows that the
--   outbound_clicks_* data-quality checks would read.
--
-- WHAT (ids from catalog.sql: Autodesk, Revit, AutoCAD, Procore)
--   * The 14 UTC days before today, except 5 days ago, which has no ledger row and
--     no rows: the "unavailable" state, never zero.
--   * Each day: Revit's page sends clicks to Autodesk's site; Autodesk's profile
--     sends one to its docs; the Revit and AutoCAD pair page sends clicks to
--     Autodesk's docs ("to you" for Autodesk) and one through an AECi listing link
--     owned by Procore ("shared" for Autodesk).
--   * 9 days ago has a ledger row with rows = 0: pulled, and nobody clicked.
--
-- Idempotent: INSERT OR REPLACE on each table's primary key.
-- =============================================================================

WITH RECURSIVE d(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM d WHERE n < 14),
days AS (SELECT n, to_char((now() AT TIME ZONE 'UTC') - make_interval(days => n), 'YYYY-MM-DD') AS day FROM d WHERE n NOT IN (5, 9))
INSERT INTO "outbound_click_daily"
  ("day", "source_entity_type", "source_key", "owner_key", "link_origin", "link_purpose",
   "product_id", "vendor_id", "pair_product_a_id", "pair_product_b_id", "owner_vendor_id",
   "clicks", "pulled_at")
SELECT day, 'product', 'b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
       'vendor', 'website', 'b0000000-0000-4000-8000-000000000001', NULL, NULL, NULL,
       'a0000000-0000-4000-8000-000000000001', 3 + n % 3, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM days
UNION ALL
SELECT day, 'vendor', 'a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
       'vendor', 'docs', NULL, 'a0000000-0000-4000-8000-000000000001', NULL, NULL,
       'a0000000-0000-4000-8000-000000000001', 1, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM days
UNION ALL
SELECT day, 'pair', 'b0000000-0000-4000-8000-000000000001:b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000001', 'vendor', 'docs', NULL, NULL,
       'b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000001', 2, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM days
UNION ALL
SELECT day, 'pair', 'b0000000-0000-4000-8000-000000000001:b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000002', 'aeci', 'listing', NULL, NULL,
       'b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000002', 1, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM days
ON CONFLICT ("day", "source_entity_type", "source_key", "owner_key", "link_origin", "link_purpose") DO UPDATE SET
  "product_id" = excluded."product_id",
  "vendor_id" = excluded."vendor_id",
  "pair_product_a_id" = excluded."pair_product_a_id",
  "pair_product_b_id" = excluded."pair_product_b_id",
  "owner_vendor_id" = excluded."owner_vendor_id",
  "clicks" = excluded."clicks",
  "pulled_at" = excluded."pulled_at"
  WHERE ("outbound_click_daily"."product_id", "outbound_click_daily"."vendor_id", "outbound_click_daily"."pair_product_a_id", "outbound_click_daily"."pair_product_b_id", "outbound_click_daily"."owner_vendor_id", "outbound_click_daily"."clicks") IS DISTINCT FROM (excluded."product_id", excluded."vendor_id", excluded."pair_product_a_id", excluded."pair_product_b_id", excluded."owner_vendor_id", excluded."clicks");

WITH RECURSIVE d(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM d WHERE n < 14)
INSERT INTO "outbound_click_pulls"
  ("day", "rows", "clicks", "unattributed", "pulled_at", "source")
SELECT to_char((now() AT TIME ZONE 'UTC') - make_interval(days => n), 'YYYY-MM-DD'),
       CASE WHEN n = 9 THEN 0 ELSE 4 END,
       CASE WHEN n = 9 THEN 0 ELSE 7 + n % 3 END,
       CASE WHEN n = 9 THEN 0 ELSE 1 END,
       to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'daily'
  FROM d WHERE n <> 5
ON CONFLICT ("day") DO UPDATE SET
  "rows" = excluded."rows",
  "clicks" = excluded."clicks",
  "unattributed" = excluded."unattributed",
  "pulled_at" = excluded."pulled_at",
  "source" = excluded."source"
  WHERE ("outbound_click_pulls"."rows", "outbound_click_pulls"."clicks", "outbound_click_pulls"."unattributed", "outbound_click_pulls"."source") IS DISTINCT FROM (excluded."rows", excluded."clicks", excluded."unattributed", excluded."source");
