-- =============================================================================
-- Search-console per-URL fixtures (AECI-936, VENDOR_PERFORMANCE_SPEC.md §3.6,
-- DATABASE_SCHEMA.md §9.20 to §9.24).
--
-- WHY
--   The five search_console_* tables are filled only by the weekly Google pull and
--   the Bing lane, and neither runs locally (no credentials). These rows give the
--   Performance page work (AECI-940, AECI-941) and its later preview fixtures a few
--   realistic shapes to read.
--
--   ⚠️  TEST FIXTURES — dev / CI only. Never staging or production. Every figure
--   and query string below is invented. None is copied from a real console.
--
-- WHAT (entity ids come from catalog.sql, looked up by slug, so a missing slug
-- stores NULL exactly as the resolver would)
--   * /products/revit: Google, three days, plus one Bing row that covers a week
--     (`period_days = 7`, the unverified Bing shape).
--   * /vendors/procore: Google, two days.
--   * /products/autocad/integrations/revit: a pair page, two days. The pair columns
--     hold both endpoints in BINARY id order and `product_id` stays NULL.
--   * /categories/bim: a non-catalogue URL. Every entity column is NULL.
--   * The pull ledger has a day with zero rows (2026-11-04), which is the
--     "zero impressions, but pulled" state, and nothing for 2026-11-05, which is
--     "never pulled".
--   * The window ledger has the 2026-10-31 window with its two URL rows, and a
--     2026-10-24 window with zero rows: pulled, and Google named no query. Both are
--     real window ends (every 7 days from 2026-08-01, `windowEndsThrough`), so the
--     gap read counts them.
--
-- Idempotent: INSERT OR REPLACE on each table's primary key.
-- =============================================================================

INSERT INTO "search_console_daily"
  ("day", "engine", "host", "url", "period_days", "product_id", "vendor_id",
   "pair_product_a_id", "pair_product_b_id", "impressions", "clicks", "ctr", "position", "fetched_at")
VALUES
  ('2026-11-01', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/revit', NULL,
   (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, 140, 6, 0.0429, 8.4, '2026-11-08T22:05:00.000Z'),
  ('2026-11-02', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/revit', NULL,
   (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, 162, 9, 0.0556, 7.9, '2026-11-08T22:05:00.000Z'),
  ('2026-11-03', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/revit', NULL,
   (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, 98, 3, 0.0306, 9.2, '2026-11-08T22:05:00.000Z'),
  ('2026-11-01', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/vendors/procore', NULL,
   NULL, (SELECT "id" FROM "vendors" WHERE "slug" = 'procore'), NULL, NULL, 41, 2, 0.0488, 12.1, '2026-11-08T22:05:00.000Z'),
  ('2026-11-02', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/vendors/procore', NULL,
   NULL, (SELECT "id" FROM "vendors" WHERE "slug" = 'procore'), NULL, NULL, 37, 0, 0, 13.6, '2026-11-08T22:05:00.000Z'),
  ('2026-11-01', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/autocad/integrations/revit', NULL,
   NULL, NULL,
   (SELECT min("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   (SELECT max("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   22, 1, 0.0455, 15.3, '2026-11-08T22:05:00.000Z'),
  ('2026-11-02', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/autocad/integrations/revit', NULL,
   NULL, NULL,
   (SELECT min("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   (SELECT max("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   18, 0, 0, 16.8, '2026-11-08T22:05:00.000Z'),
  ('2026-11-01', 'google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/categories/bim', NULL,
   NULL, NULL, NULL, NULL, 9, 0, 0, 31.5, '2026-11-08T22:05:00.000Z'),
  ('2026-10-27', 'bing', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/revit', 7,
   (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, 55, 2, NULL, NULL, '2026-11-08T22:20:00.000Z')
ON CONFLICT ("day", "engine", "host", "url") DO UPDATE SET
  "period_days" = excluded."period_days",
  "product_id" = excluded."product_id",
  "vendor_id" = excluded."vendor_id",
  "pair_product_a_id" = excluded."pair_product_a_id",
  "pair_product_b_id" = excluded."pair_product_b_id",
  "impressions" = excluded."impressions",
  "clicks" = excluded."clicks",
  "ctr" = excluded."ctr",
  "position" = excluded."position",
  "fetched_at" = excluded."fetched_at"
  WHERE ("search_console_daily"."period_days", "search_console_daily"."product_id", "search_console_daily"."vendor_id", "search_console_daily"."pair_product_a_id", "search_console_daily"."pair_product_b_id", "search_console_daily"."impressions", "search_console_daily"."clicks", "search_console_daily"."ctr", "search_console_daily"."position", "search_console_daily"."fetched_at") IS DISTINCT FROM (excluded."period_days", excluded."product_id", excluded."vendor_id", excluded."pair_product_a_id", excluded."pair_product_b_id", excluded."impressions", excluded."clicks", excluded."ctr", excluded."position", excluded."fetched_at");

INSERT INTO "search_console_pulls"
  ("engine", "host", "day", "rows", "truncated", "fetched_at", "source")
VALUES
  ('google', 'www.aecintegrations.com', '2026-11-01', 4, false, '2026-11-08T22:05:00.000Z', 'weekly'),
  ('google', 'www.aecintegrations.com', '2026-11-02', 3, false, '2026-11-08T22:05:00.000Z', 'weekly'),
  ('google', 'www.aecintegrations.com', '2026-11-03', 1, false, '2026-11-08T22:05:00.000Z', 'weekly'),
  ('google', 'www.aecintegrations.com', '2026-11-04', 0, false, '2026-11-08T22:05:00.000Z', 'weekly'),
  ('bing', 'www.aecintegrations.com', '2026-10-27', 1, false, '2026-11-08T22:20:00.000Z', 'weekly')
ON CONFLICT ("engine", "host", "day") DO UPDATE SET
  "rows" = excluded."rows",
  "truncated" = excluded."truncated",
  "fetched_at" = excluded."fetched_at",
  "source" = excluded."source"
  WHERE ("search_console_pulls"."rows", "search_console_pulls"."truncated", "search_console_pulls"."fetched_at", "search_console_pulls"."source") IS DISTINCT FROM (excluded."rows", excluded."truncated", excluded."fetched_at", excluded."source");

INSERT INTO "search_console_url_status"
  ("engine", "url", "host", "verdict", "coverage_state", "last_crawled_at", "discovered_at",
   "canonical_url", "http_status", "product_id", "vendor_id", "pair_product_a_id", "pair_product_b_id", "checked_at")
VALUES
  ('google', 'https://www.aecintegrations.com/products/revit', 'www.aecintegrations.com', 'PASS',
   'Submitted and indexed', '2026-11-05T03:12:00.000Z', NULL,
   'https://www.aecintegrations.com/products/revit', 200,
   (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, '2026-11-08T23:00:00.000Z'),
  ('google', 'https://www.aecintegrations.com/products/autocad/integrations/revit', 'www.aecintegrations.com', 'NEUTRAL',
   'Discovered - currently not indexed', NULL, NULL, NULL, NULL,
   NULL, NULL,
   (SELECT min("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   (SELECT max("id") FROM "products" WHERE "slug" IN ('autocad', 'revit')),
   '2026-11-08T23:00:00.000Z'),
  ('bing', 'https://www.aecintegrations.com/vendors/procore', 'www.aecintegrations.com', NULL,
   NULL, '2026-11-02T10:40:00.000Z', '2026-09-20T00:00:00.000Z', NULL, 200,
   NULL, (SELECT "id" FROM "vendors" WHERE "slug" = 'procore'), NULL, NULL, '2026-11-08T23:10:00.000Z')
ON CONFLICT ("engine", "url") DO UPDATE SET
  "host" = excluded."host",
  "verdict" = excluded."verdict",
  "coverage_state" = excluded."coverage_state",
  "last_crawled_at" = excluded."last_crawled_at",
  "discovered_at" = excluded."discovered_at",
  "canonical_url" = excluded."canonical_url",
  "http_status" = excluded."http_status",
  "product_id" = excluded."product_id",
  "vendor_id" = excluded."vendor_id",
  "pair_product_a_id" = excluded."pair_product_a_id",
  "pair_product_b_id" = excluded."pair_product_b_id",
  "checked_at" = excluded."checked_at"
  WHERE ("search_console_url_status"."host", "search_console_url_status"."verdict", "search_console_url_status"."coverage_state", "search_console_url_status"."last_crawled_at", "search_console_url_status"."discovered_at", "search_console_url_status"."canonical_url", "search_console_url_status"."http_status", "search_console_url_status"."product_id", "search_console_url_status"."vendor_id", "search_console_url_status"."pair_product_a_id", "search_console_url_status"."pair_product_b_id", "search_console_url_status"."checked_at") IS DISTINCT FROM (excluded."host", excluded."verdict", excluded."coverage_state", excluded."last_crawled_at", excluded."discovered_at", excluded."canonical_url", excluded."http_status", excluded."product_id", excluded."vendor_id", excluded."pair_product_a_id", excluded."pair_product_b_id", excluded."checked_at");

INSERT INTO "search_console_query_windows"
  ("engine", "host", "url", "window_end", "window_start", "distinct_queries", "named_clicks",
   "named_impressions", "top_queries", "truncated", "product_id", "vendor_id",
   "pair_product_a_id", "pair_product_b_id", "fetched_at")
VALUES
  ('google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/products/revit', '2026-10-31', '2026-10-04',
   23, 14, 310,
   '[{"query":"revit integrations","clicks":6,"impressions":88,"position":6.2},{"query":"revit procore sync","clicks":4,"impressions":61,"position":7.5},{"query":"revit api connectors","clicks":2,"impressions":40,"position":9.8},{"query":"bim software integrations","clicks":1,"impressions":72,"position":14.1},{"query":"revit to estimating software","clicks":1,"impressions":49,"position":11.0}]',
   false, (SELECT "id" FROM "products" WHERE "slug" = 'revit'), NULL, NULL, NULL, '2026-11-08T22:05:00.000Z'),
  ('google', 'www.aecintegrations.com', 'https://www.aecintegrations.com/vendors/procore', '2026-10-31', '2026-10-04',
   4, 2, 51,
   '[{"query":"procore partners","clicks":2,"impressions":30,"position":10.4},{"query":"procore app marketplace alternatives","clicks":0,"impressions":21,"position":18.9}]',
   false, NULL, (SELECT "id" FROM "vendors" WHERE "slug" = 'procore'), NULL, NULL, '2026-11-08T22:05:00.000Z')
ON CONFLICT ("engine", "host", "url", "window_end") DO UPDATE SET
  "window_start" = excluded."window_start",
  "distinct_queries" = excluded."distinct_queries",
  "named_clicks" = excluded."named_clicks",
  "named_impressions" = excluded."named_impressions",
  "top_queries" = excluded."top_queries",
  "truncated" = excluded."truncated",
  "product_id" = excluded."product_id",
  "vendor_id" = excluded."vendor_id",
  "pair_product_a_id" = excluded."pair_product_a_id",
  "pair_product_b_id" = excluded."pair_product_b_id",
  "fetched_at" = excluded."fetched_at"
  WHERE ("search_console_query_windows"."window_start", "search_console_query_windows"."distinct_queries", "search_console_query_windows"."named_clicks", "search_console_query_windows"."named_impressions", "search_console_query_windows"."top_queries", "search_console_query_windows"."truncated", "search_console_query_windows"."product_id", "search_console_query_windows"."vendor_id", "search_console_query_windows"."pair_product_a_id", "search_console_query_windows"."pair_product_b_id", "search_console_query_windows"."fetched_at") IS DISTINCT FROM (excluded."window_start", excluded."distinct_queries", excluded."named_clicks", excluded."named_impressions", excluded."top_queries", excluded."truncated", excluded."product_id", excluded."vendor_id", excluded."pair_product_a_id", excluded."pair_product_b_id", excluded."fetched_at");

INSERT INTO "search_console_window_pulls"
  ("engine", "host", "window_end", "window_start", "rows", "truncated", "fetched_at", "source")
VALUES
  ('google', 'www.aecintegrations.com', '2026-10-31', '2026-10-04', 2, false, '2026-11-08T22:05:00.000Z', 'weekly'),
  ('google', 'www.aecintegrations.com', '2026-10-24', '2026-09-27', 0, false, '2026-11-08T22:05:00.000Z', 'weekly')
ON CONFLICT ("engine", "host", "window_end") DO UPDATE SET
  "window_start" = excluded."window_start",
  "rows" = excluded."rows",
  "truncated" = excluded."truncated",
  "fetched_at" = excluded."fetched_at",
  "source" = excluded."source"
  WHERE ("search_console_window_pulls"."window_start", "search_console_window_pulls"."rows", "search_console_window_pulls"."truncated", "search_console_window_pulls"."fetched_at", "search_console_window_pulls"."source") IS DISTINCT FROM (excluded."window_start", excluded."rows", excluded."truncated", excluded."fetched_at", excluded."source");
