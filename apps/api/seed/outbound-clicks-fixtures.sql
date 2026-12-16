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
days AS (SELECT n, date('now', '-' || n || ' day') AS day FROM d WHERE n NOT IN (5, 9))
INSERT OR REPLACE INTO "outbound_click_daily"
  ("day", "source_entity_type", "source_key", "owner_key", "link_origin", "link_purpose",
   "product_id", "vendor_id", "pair_product_a_id", "pair_product_b_id", "owner_vendor_id",
   "clicks", "pulled_at")
SELECT day, 'product', 'b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
       'vendor', 'website', 'b0000000-0000-4000-8000-000000000001', NULL, NULL, NULL,
       'a0000000-0000-4000-8000-000000000001', 3 + n % 3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM days
UNION ALL
SELECT day, 'vendor', 'a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
       'vendor', 'docs', NULL, 'a0000000-0000-4000-8000-000000000001', NULL, NULL,
       'a0000000-0000-4000-8000-000000000001', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM days
UNION ALL
SELECT day, 'pair', 'b0000000-0000-4000-8000-000000000001:b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000001', 'vendor', 'docs', NULL, NULL,
       'b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000001', 2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM days
UNION ALL
SELECT day, 'pair', 'b0000000-0000-4000-8000-000000000001:b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000002', 'aeci', 'listing', NULL, NULL,
       'b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002',
       'a0000000-0000-4000-8000-000000000002', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM days;

WITH RECURSIVE d(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM d WHERE n < 14)
INSERT OR REPLACE INTO "outbound_click_pulls"
  ("day", "rows", "clicks", "unattributed", "pulled_at", "source")
SELECT date('now', '-' || n || ' day'),
       CASE WHEN n = 9 THEN 0 ELSE 4 END,
       CASE WHEN n = 9 THEN 0 ELSE 7 + n % 3 END,
       CASE WHEN n = 9 THEN 0 ELSE 1 END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       'daily'
  FROM d WHERE n <> 5;
