-- =============================================================================
-- Connector-lists fixture for the Postgres app database (AECI-1788, AECI-1891 e2e).
--
-- WHY THIS FILE EXISTS
--   `products-connector-lists.spec.ts` needs a page with a Via lane and more than
--   20 rows (the AECI-1891 deferred-cut defect) and a connector that powers more
--   than 20 pairs. No other seed product has either, so without this file every
--   case in that spec would find nothing. This file seeds both.
--
--   ⚠️  TEST FIXTURES — dev / CI only. Never staging or production. Only the
--   local `db:seed:local` chain runs this file (`scripts/seed-local.ts`).
--   The deploy seed step (`scripts/pg-migrate.ts`) runs taxonomy.sql,
--   data-objects.sql and trades.sql only.
--
-- WHAT IT SEEDS (29 products and their one vendor; no category, review or claim)
--   * fixture-connector-hub "Zz Fixture Connector Hub", connector. Powers 39 pairs
--     through connector_evidenced_pairs: Hub One with partners 01-24, and the
--     hybrid with partners 11-25.
--   * fixture-hybrid-via "Zz Fixture Hybrid Via", hybrid. 25 endpoint rows: 10
--     direct integrations (partners 01-10) and 15 rows via the connector above
--     (partners 11-25), so its Integrations section has a Via lane past 20 rows.
--     It also powers 21 pairs: Hub Two with partners 01-21.
--   * Hub One, Hub Two and 25 partners, fixture-connector-lists-*.
--   * One vendor, fixture-connector-lists-vendor "Zz Fixture Connector Lists
--     Vendor", primary on all 29 products. Unverified and with no license, so the
--     paid-plan mirror has nothing to agree with. Without a vendor every product
--     would be a products_without_vendor finding in the scheduled data-quality run.
--   * integration_count follows the recompute rule (recompute-counts.ts): live
--     integrations where the product is an endpoint, plus evidenced pairs where it
--     is an endpoint or the connector.
--
-- KEPT OUT OF THE WAY OF OTHER TESTS
--   * Every name starts "Zz Fixture", so A to Z lists put these last.
--   * created_at is 2020-01-01, so "Newest" lists keep their top.
--   * No taxonomy term, review or claim. Every product is promoted and has a
--     vendor, so the scheduled data-quality checks add no finding
--     (src/test/seed-data-quality.spec.ts runs them over the seed chain).
--
-- IDS: 00000000-0000-4000-8000-00000000190x (products 1900-1935, vendor 1904),
--      -00000000200x (evidenced pairs), -00000000210x (integrations).
--   product_a_id < product_b_id on every evidenced pair (the canonical_order CHECK):
--   the hybrid and the hubs take lower ids than the partners.
-- ORDER: after connector-fixtures.sql. Idempotent: upsert on slug, no-op on ids.
-- =============================================================================

INSERT INTO "products" ("id","slug","name","description","website","product_role","integration_count","review_count","research_status","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000001900','fixture-hybrid-via','Zz Fixture Hybrid Via','Fixture hybrid with a Via lane past twenty rows that also powers twenty-one pairs.','https://example.com/fixture-hybrid-via','hybrid',46,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001901','fixture-connector-hub','Zz Fixture Connector Hub','Fixture connector that powers thirty-nine pairs across two hubs.','https://example.com/fixture-connector-hub','connector',39,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001902','fixture-connector-lists-hub-one','Zz Fixture Hub One','Fixture hub product for the connector lists fixture.','https://example.com/fixture-connector-lists-hub-one','application',24,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001903','fixture-connector-lists-hub-two','Zz Fixture Hub Two','Fixture hub product for the connector lists fixture.','https://example.com/fixture-connector-lists-hub-two','application',21,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001911','fixture-connector-lists-partner-01','Zz Fixture Partner 01','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-01','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001912','fixture-connector-lists-partner-02','Zz Fixture Partner 02','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-02','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001913','fixture-connector-lists-partner-03','Zz Fixture Partner 03','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-03','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001914','fixture-connector-lists-partner-04','Zz Fixture Partner 04','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-04','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001915','fixture-connector-lists-partner-05','Zz Fixture Partner 05','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-05','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001916','fixture-connector-lists-partner-06','Zz Fixture Partner 06','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-06','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001917','fixture-connector-lists-partner-07','Zz Fixture Partner 07','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-07','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001918','fixture-connector-lists-partner-08','Zz Fixture Partner 08','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-08','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001919','fixture-connector-lists-partner-09','Zz Fixture Partner 09','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-09','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001920','fixture-connector-lists-partner-10','Zz Fixture Partner 10','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-10','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001921','fixture-connector-lists-partner-11','Zz Fixture Partner 11','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-11','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001922','fixture-connector-lists-partner-12','Zz Fixture Partner 12','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-12','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001923','fixture-connector-lists-partner-13','Zz Fixture Partner 13','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-13','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001924','fixture-connector-lists-partner-14','Zz Fixture Partner 14','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-14','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001925','fixture-connector-lists-partner-15','Zz Fixture Partner 15','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-15','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001926','fixture-connector-lists-partner-16','Zz Fixture Partner 16','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-16','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001927','fixture-connector-lists-partner-17','Zz Fixture Partner 17','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-17','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001928','fixture-connector-lists-partner-18','Zz Fixture Partner 18','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-18','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001929','fixture-connector-lists-partner-19','Zz Fixture Partner 19','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-19','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001930','fixture-connector-lists-partner-20','Zz Fixture Partner 20','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-20','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001931','fixture-connector-lists-partner-21','Zz Fixture Partner 21','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-21','application',3,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001932','fixture-connector-lists-partner-22','Zz Fixture Partner 22','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-22','application',2,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001933','fixture-connector-lists-partner-23','Zz Fixture Partner 23','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-23','application',2,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001934','fixture-connector-lists-partner-24','Zz Fixture Partner 24','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-24','application',2,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000001935','fixture-connector-lists-partner-25','Zz Fixture Partner 25','Fixture partner product for the connector lists fixture.','https://example.com/fixture-connector-lists-partner-25','application',1,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("slug") DO UPDATE SET
  "name" = excluded."name",
  "description" = excluded."description",
  "website" = excluded."website",
  "product_role" = excluded."product_role",
  "integration_count" = excluded."integration_count",
  "research_status" = excluded."research_status",
  "promotion_status" = excluded."promotion_status",
  "created_at" = excluded."created_at"
  WHERE ("products"."name", "products"."description", "products"."website", "products"."product_role", "products"."integration_count", "products"."research_status", "products"."promotion_status", "products"."created_at") IS DISTINCT FROM (excluded."name", excluded."description", excluded."website", excluded."product_role", excluded."integration_count", excluded."research_status", excluded."promotion_status", excluded."created_at");

-- The one vendor, unverified, no license.
INSERT INTO "vendors" ("id","slug","company_name","website","verified","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000001904','fixture-connector-lists-vendor','Zz Fixture Connector Lists Vendor','https://example.com/fixture-connector-lists-vendor',false,'promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("slug") DO UPDATE SET
  "company_name" = excluded."company_name",
  "verified" = excluded."verified",
  "promotion_status" = excluded."promotion_status"
  WHERE ("vendors"."company_name", "vendors"."verified", "vendors"."promotion_status") IS DISTINCT FROM (excluded."company_name", excluded."verified", excluded."promotion_status");

INSERT INTO "product_vendors" ("product_id","vendor_id","is_primary","created_at")
  SELECT p.id, '00000000-0000-4000-8000-000000001904', true, '2020-01-01T00:00:00.000Z' FROM "products" p
  WHERE p.slug IN ('fixture-hybrid-via','fixture-connector-hub')
     OR p.slug LIKE 'fixture-connector-lists-%'
ON CONFLICT ("product_id","vendor_id") DO NOTHING;

-- Direct integrations (10): the hybrid with partners 01-10.
INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","mechanism_kind","mechanism_name","direction","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002101','Zz Fixture Hybrid Via and Partner 01','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001911','api','REST API','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002102','Zz Fixture Hybrid Via and Partner 02','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001912','api','REST API','b_to_a','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002103','Zz Fixture Hybrid Via and Partner 03','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001913','api','REST API','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002104','Zz Fixture Hybrid Via and Partner 04','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001914','api','REST API','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002105','Zz Fixture Hybrid Via and Partner 05','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001915','api','REST API','b_to_a','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002106','Zz Fixture Hybrid Via and Partner 06','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001916','api','REST API','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002107','Zz Fixture Hybrid Via and Partner 07','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001917','api','REST API','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002108','Zz Fixture Hybrid Via and Partner 08','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001918','api','REST API','b_to_a','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002109','Zz Fixture Hybrid Via and Partner 09','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001919','api','REST API','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002110','Zz Fixture Hybrid Via and Partner 10','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001920','api','REST API','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- Evidenced pairs (60): 39 powered by the connector, 21 powered by the hybrid.
INSERT INTO "connector_evidenced_pairs" ("id","connector_product_id","product_a_id","product_b_id","name","mechanism_name","direction","maintained_by","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002001','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001911','Zz Fixture Hub One and Partner 01','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002002','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001912','Zz Fixture Hub One and Partner 02','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002003','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001913','Zz Fixture Hub One and Partner 03','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002004','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001914','Zz Fixture Hub One and Partner 04','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002005','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001915','Zz Fixture Hub One and Partner 05','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002006','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001916','Zz Fixture Hub One and Partner 06','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002007','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001917','Zz Fixture Hub One and Partner 07','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002008','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001918','Zz Fixture Hub One and Partner 08','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002009','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001919','Zz Fixture Hub One and Partner 09','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002010','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001920','Zz Fixture Hub One and Partner 10','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002011','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001921','Zz Fixture Hub One and Partner 11','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002012','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001922','Zz Fixture Hub One and Partner 12','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002013','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001923','Zz Fixture Hub One and Partner 13','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002014','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001924','Zz Fixture Hub One and Partner 14','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002015','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001925','Zz Fixture Hub One and Partner 15','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002016','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001926','Zz Fixture Hub One and Partner 16','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002017','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001927','Zz Fixture Hub One and Partner 17','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002018','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001928','Zz Fixture Hub One and Partner 18','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002019','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001929','Zz Fixture Hub One and Partner 19','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002020','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001930','Zz Fixture Hub One and Partner 20','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002021','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001931','Zz Fixture Hub One and Partner 21','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002022','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001932','Zz Fixture Hub One and Partner 22','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002023','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001933','Zz Fixture Hub One and Partner 23','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002024','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001902','00000000-0000-4000-8000-000000001934','Zz Fixture Hub One and Partner 24','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002025','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001921','Zz Fixture Hybrid Via and Partner 11','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002026','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001922','Zz Fixture Hybrid Via and Partner 12','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002027','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001923','Zz Fixture Hybrid Via and Partner 13','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002028','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001924','Zz Fixture Hybrid Via and Partner 14','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002029','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001925','Zz Fixture Hybrid Via and Partner 15','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002030','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001926','Zz Fixture Hybrid Via and Partner 16','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002031','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001927','Zz Fixture Hybrid Via and Partner 17','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002032','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001928','Zz Fixture Hybrid Via and Partner 18','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002033','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001929','Zz Fixture Hybrid Via and Partner 19','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002034','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001930','Zz Fixture Hybrid Via and Partner 20','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002035','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001931','Zz Fixture Hybrid Via and Partner 21','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002036','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001932','Zz Fixture Hybrid Via and Partner 22','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002037','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001933','Zz Fixture Hybrid Via and Partner 23','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002038','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001934','Zz Fixture Hybrid Via and Partner 24','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002039','00000000-0000-4000-8000-000000001901','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001935','Zz Fixture Hybrid Via and Partner 25','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002040','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001911','Zz Fixture Hub Two and Partner 01','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002041','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001912','Zz Fixture Hub Two and Partner 02','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002042','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001913','Zz Fixture Hub Two and Partner 03','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002043','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001914','Zz Fixture Hub Two and Partner 04','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002044','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001915','Zz Fixture Hub Two and Partner 05','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002045','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001916','Zz Fixture Hub Two and Partner 06','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002046','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001917','Zz Fixture Hub Two and Partner 07','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002047','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001918','Zz Fixture Hub Two and Partner 08','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002048','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001919','Zz Fixture Hub Two and Partner 09','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002049','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001920','Zz Fixture Hub Two and Partner 10','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002050','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001921','Zz Fixture Hub Two and Partner 11','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002051','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001922','Zz Fixture Hub Two and Partner 12','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002052','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001923','Zz Fixture Hub Two and Partner 13','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002053','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001924','Zz Fixture Hub Two and Partner 14','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002054','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001925','Zz Fixture Hub Two and Partner 15','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002055','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001926','Zz Fixture Hub Two and Partner 16','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002056','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001927','Zz Fixture Hub Two and Partner 17','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002057','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001928','Zz Fixture Hub Two and Partner 18','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002058','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001929','Zz Fixture Hub Two and Partner 19','Prebuilt flow','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002059','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001930','Zz Fixture Hub Two and Partner 20','Prebuilt flow','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002060','00000000-0000-4000-8000-000000001900','00000000-0000-4000-8000-000000001903','00000000-0000-4000-8000-000000001931','Zz Fixture Hub Two and Partner 21','Prebuilt flow','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;
