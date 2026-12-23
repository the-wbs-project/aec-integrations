-- =============================================================================
-- Product relation fixtures for the Postgres app database (AECI-2343, STAGE_1_5_SPEC.md §14).
--
-- WHY THIS FILE EXISTS
--   `product_extensions` rows of `kind = 'module'` and `product_data_objects` are
--   written only by promote, a proposal accept and the admin link route, so no fresh
--   local database has a platform family. These rows give AECI-2344 (the "Through
--   {platform}" lane and the "Part of" / "Products on" cards) and AECI-2345 (the
--   portal picker and the hidden-row warning) one realistic family to build against.
--
--   ⚠️  TEST FIXTURES — dev / CI only. Never staging or production. Only the local
--   `db:seed:local` chain runs this file. Real rows arrive through POST /api/promote.
--
-- THE FAMILY
--   Keystone is a fictional construction platform shaped like Procore: one tenant and
--   one API, with two modules that run on it. Names start "Zz" so A to Z lists put
--   them last, and created_at is 2020-01-01 so "Newest" lists keep their top.
--
--   * fixture-keystone              "Zz Keystone", the PLATFORM.
--                                   Its list is the data every module shares (§14.5):
--                                   projects, directory-contacts.
--   * fixture-keystone-quality      "Zz Keystone Quality & Safety", a MODULE.
--                                   Holds inspections, punch-lists, photos, daily-logs.
--   * fixture-keystone-financials   "Zz Keystone Financials", a MODULE.
--                                   Holds budgets, change-orders, invoices-payments,
--                                   commitments.
--   All three belong to the vendor "Zz Keystone Software".
--
--   Five partners, all under the vendor "Zz Fieldware Labs", each in one platform row:
--
--   row  platform ↔ partner        claims (data objects)          lane match (§14.8)
--   ───  ──────────────────────    ────────────────────────────    ──────────────────────────
--   …30  SiteCam → Keystone        photos                          Quality & Safety only
--   …31  Keystone ↔ LedgerLine ERP invoices-payments, budgets      Financials only
--   …32  Keystone ↔ Closeout Hub   punch-lists, change-orders      both modules
--   …33  Keystone ↔ CrewBook       directory-contacts, projects    neither: platform-wide only
--   …34  Keystone ↔ DocuVault      no claims                       neither: ruling 9
--
--   …35  Quality & Safety → Financials, change-orders: a sibling-to-sibling handoff.
--        An ordinary integration on both module pages (ruling 13). It never enters a
--        shared lane, because its other end is in the same family.
--
--   CONNECTOR ENDPOINT ROWS (AECI-2406). Four connector products under the vendor
--   "Zz Conduit Software", each an Integration platform. Each row is review-side
--   Convention A: the connector is an endpoint AND the powering product
--   (`powered_by_product_id` = the connector, `mechanism_kind` = iPaaS). Chris ruled on
--   2026-12-07 that these rows join the lane, matched by data like any other row. Each
--   renders flat, with the connector as the partner, and links the Keystone pair page.
--
--   row  platform → connector      claims (data objects)          lane match (§14.8)
--   ───  ──────────────────────    ────────────────────────────    ──────────────────────────
--   …36  Keystone → FlowBridge     budgets                         Financials only
--   …37  Keystone → SyncRail       projects                        neither: platform-wide only
--   …38  Keystone → PipeWorks      no claims                       neither: ruling 9
--   …39  Keystone → LinkMesh       commitments                     Financials, HIDDEN (ruling 10)
--
--   …60  Financials → LinkMesh, commitments: Financials' own connector endpoint row. It
--        is a direct row on Financials (§13.2(a) keeps Convention A in the direct lane),
--        and its partner is LinkMesh, so it hides …39 on Financials. The vendor portal's
--        hidden-row warning names …39 with …60 as the row that hid it.
--
--   CONNECTOR-DELIVERED PAIRS (AECI-2407). Two Sync Services under "Zz Conduit
--   Software", Zz RelaySync (…13) and Zz TallyBridge (…14), deliver pairs stored in
--   `connector_evidenced_pairs`. Four more partners under "Zz Fieldware Labs": Zz
--   PunchPro (…15), Zz FieldSnap (…16), Zz CostLedger (…17) and Zz BidBook (…2290,
--   below the family's ids on purpose). Chris ruled on
--   2026-12-07 that these pairs join the lane as "Via {connector}" groups, and that a
--   connector pair is hidden only by the module's own row to the same partner THROUGH
--   THE SAME CONNECTOR. Pair ids are …240x, claims …241x, attestations …242x, and
--   …2450 to …2452 for the slot-B pair.
--
--   pair    filed on ↔ partner, connector       claims        lane match (§14.8)
--   ──────  ────────────────────────────────    ───────────   ───────────────────────────
--   …2400   Keystone ↔ LedgerLine, TallyBridge   budgets       Financials, Via TallyBridge
--   …2401   Keystone ↔ CrewBook, RelaySync       projects      neither: platform-wide only
--   …2402   Keystone ↔ DocuVault, RelaySync      no claims     neither: ruling 9
--   …2403   Keystone ↔ PunchPro, TallyBridge     punch-lists   Quality & Safety, HIDDEN by …2404
--   …2404   Quality ↔ PunchPro, TallyBridge      punch-lists   Quality's own pair: its Via
--                                                              TallyBridge group. It hides
--                                                              …2403, the same connector
--   …2405   Keystone ↔ FieldSnap, RelaySync      photos        Quality & Safety, Via RelaySync,
--                                                              NOT hidden by Quality's native
--                                                              row …65 to FieldSnap
--   …2406   Keystone ↔ CostLedger, RelaySync     commitments   Financials, Via RelaySync, NOT
--                                                              hidden by …2407 (another
--                                                              connector)
--   …2407   Financials ↔ CostLedger, TallyBridge commitments   Financials' own pair
--   …2408   Financials ↔ SiteCam, RelaySync      photos        Quality & Safety, Via RelaySync,
--                                                              "On Zz Keystone Financials"
--   …2409   Keystone ↔ LedgerLine, RelaySync     invoices-     neither: VETOED by Zz Keystone
--                                                payments      Software (§11e), so not live
--   …2450   BidBook → Keystone, RelaySync        budgets       Financials, Via RelaySync. The one
--                                                              pair with the family record in
--                                                              slot B: BidBook (…2290) is A
--
--   …65  Quality & Safety → FieldSnap, native, no claims: Quality's own direct row. It
--        does not hide …2405, a connector pair to the same partner.
--
--   So Quality & Safety's lane is Closeout Hub and SiteCam (plain), then "Via Zz
--   RelaySync" with FieldSnap and SiteCam. Financials' lane is Closeout Hub, FlowBridge
--   and LedgerLine ERP (plain), then "Via Zz RelaySync" with BidBook and CostLedger, then
--   "Via Zz TallyBridge" with LedgerLine ERP: the group with more rows first.
--
--   Every claim carries the `aeci` attestation promote writes, so it is publicly
--   backed. Apart from …60, …2404 and …65, no own row on a module names a platform
--   partner, so nothing else is hidden. integration_count is recomputed at the end by
--   the live rule.
--
-- ORDER: runs after data-objects.sql (lists and claims name data objects by id).
-- Idempotent: rows upsert on slug or no-op on their fixed ids.
-- =============================================================================

INSERT INTO "vendors" ("id","slug","company_name","description","website","verified","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002300','fixture-keystone-software','Zz Keystone Software','Fixture vendor of the Keystone platform family (AECI-2343).','https://example.com/fixture-keystone-software',false,'promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002301','fixture-fieldware-labs','Zz Fieldware Labs','Fixture vendor of the Keystone family''s integration partners (AECI-2343).','https://example.com/fixture-fieldware-labs',false,'promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002302','fixture-conduit-software','Zz Conduit Software','Fixture vendor of the Keystone family''s connector partners (AECI-2406).','https://example.com/fixture-conduit-software',false,'promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("slug") DO UPDATE SET
  "company_name" = excluded."company_name",
  "description" = excluded."description",
  "website" = excluded."website"
  WHERE ("vendors"."company_name", "vendors"."description", "vendors"."website") IS DISTINCT FROM (excluded."company_name", excluded."description", excluded."website");

INSERT INTO "products" ("id","slug","name","description","website","product_role","integration_count","review_count","research_status","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002310','fixture-keystone','Zz Keystone','Fixture construction platform: projects, directory and the modules that run on it.','https://example.com/fixture-keystone','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002311','fixture-keystone-quality','Zz Keystone Quality & Safety','Fixture module: inspections, punch lists and site photos, on the Keystone platform.','https://example.com/fixture-keystone/quality','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','fixture-keystone-financials','Zz Keystone Financials','Fixture module: budgets, change orders and invoices, on the Keystone platform.','https://example.com/fixture-keystone/financials','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002320','fixture-sitecam','Zz SiteCam','Fixture partner: jobsite photo capture.','https://example.com/fixture-sitecam','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002321','fixture-ledgerline-erp','Zz LedgerLine ERP','Fixture partner: construction accounting.','https://example.com/fixture-ledgerline-erp','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002322','fixture-closeout-hub','Zz Closeout Hub','Fixture partner: closeout and turnover packages.','https://example.com/fixture-closeout-hub','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002323','fixture-crewbook','Zz CrewBook','Fixture partner: company and crew directory.','https://example.com/fixture-crewbook','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002324','fixture-docuvault','Zz DocuVault','Fixture partner: document storage.','https://example.com/fixture-docuvault','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002325','fixture-flowbridge','Zz FlowBridge','Fixture connector: an integration platform with a Keystone connector.','https://example.com/fixture-flowbridge','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002326','fixture-syncrail','Zz SyncRail','Fixture connector: an integration platform with a Keystone connector.','https://example.com/fixture-syncrail','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002327','fixture-pipeworks','Zz PipeWorks','Fixture connector: an integration platform with a Keystone connector.','https://example.com/fixture-pipeworks','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002328','fixture-linkmesh','Zz LinkMesh','Fixture connector: an integration platform with Keystone and Keystone Financials connectors.','https://example.com/fixture-linkmesh','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("slug") DO UPDATE SET
  "name" = excluded."name",
  "description" = excluded."description",
  "website" = excluded."website",
  "product_role" = excluded."product_role",
  "research_status" = excluded."research_status",
  "promotion_status" = excluded."promotion_status",
  "created_at" = excluded."created_at"
  WHERE ("products"."name", "products"."description", "products"."website", "products"."product_role", "products"."research_status", "products"."promotion_status", "products"."created_at") IS DISTINCT FROM (excluded."name", excluded."description", excluded."website", excluded."product_role", excluded."research_status", excluded."promotion_status", excluded."created_at");

INSERT INTO "product_vendors" ("product_id","vendor_id","is_primary","created_at") VALUES
  ('00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002300',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002311','00000000-0000-4000-8000-000000002300',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002300',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002320','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002321','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002322','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002323','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002324','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002325','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002326','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002327','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002328','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z')
ON CONFLICT DO NOTHING;

-- The connector kind (§13.13). An UPDATE, as in connector-fixtures.sql, so a database
-- seeded before these rows took the kind picks it up on a re-seed.
UPDATE products SET connector_kind = 'integration_platform'
  WHERE id IN ('00000000-0000-4000-8000-000000002325','00000000-0000-4000-8000-000000002326',
               '00000000-0000-4000-8000-000000002327','00000000-0000-4000-8000-000000002328');

-- The two module links. `host_product_id` is the platform (§14.3).
INSERT INTO "product_extensions" ("product_id","host_product_id","kind","created_at") VALUES
  ('00000000-0000-4000-8000-000000002311','00000000-0000-4000-8000-000000002310','module','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002310','module','2020-01-01T00:00:00.000Z')
ON CONFLICT DO NOTHING;

-- The three lists. Data object ids are the UUIDv5 ids in data-objects.sql.
INSERT INTO "product_data_objects" ("product_id","data_object_id","created_at") VALUES
  -- Keystone, platform-wide: projects, directory-contacts.
  ('00000000-0000-4000-8000-000000002310','d0a80355-d3b7-5a7c-8e35-7246437edf68','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002310','da30093b-e634-5687-84ed-bdb2addeb8aa','2020-01-01T00:00:00.000Z'),
  -- Quality & Safety: inspections, punch-lists, photos, daily-logs.
  ('00000000-0000-4000-8000-000000002311','155a9150-22df-5de0-ac83-1bb997701903','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002311','e9f15d64-0b81-5c69-a51e-422a2cee3714','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002311','fc631005-5da7-562b-83f9-30ff697c8643','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002311','f761f27f-b688-5a7d-a52c-108612f9aab9','2020-01-01T00:00:00.000Z'),
  -- Financials: budgets, change-orders, invoices-payments, commitments.
  ('00000000-0000-4000-8000-000000002312','32a8cbf5-7bde-5fea-ada9-4ae7a3dea1eb','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','94eec696-7e24-5141-a654-27d79aeec1ef','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','d302efc3-4443-56a2-b803-3de64db60393','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002312','d095ecd1-21e2-5610-b653-b643d2be68ff','2020-01-01T00:00:00.000Z')
ON CONFLICT DO NOTHING;

INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","mechanism_kind","mechanism_name","direction","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002330','Zz SiteCam → Zz Keystone','00000000-0000-4000-8000-000000002320','00000000-0000-4000-8000-000000002310','marketplace-app','Keystone App Marketplace','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002331','Zz Keystone ↔ Zz LedgerLine ERP','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002321','api','REST API','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002332','Zz Keystone ↔ Zz Closeout Hub','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002322','marketplace-app','Keystone App Marketplace','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002333','Zz Keystone ↔ Zz CrewBook','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002323','api','REST API','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002334','Zz Keystone ↔ Zz DocuVault','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002324','native','Native integration','both','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002335','Zz Keystone Quality & Safety → Zz Keystone Financials','00000000-0000-4000-8000-000000002311','00000000-0000-4000-8000-000000002312','native','Native integration','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- The connector endpoint rows (AECI-2406): Convention A, so `powered_by_product_id` is
-- the connector, which is also the target.
INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","powered_by_product_id","mechanism_kind","mechanism_name","direction","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002336','Zz Keystone → Zz FlowBridge','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002325','00000000-0000-4000-8000-000000002325','iPaaS','FlowBridge Keystone connector','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002337','Zz Keystone → Zz SyncRail','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002326','00000000-0000-4000-8000-000000002326','iPaaS','SyncRail Keystone connector','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002338','Zz Keystone → Zz PipeWorks','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002327','00000000-0000-4000-8000-000000002327','iPaaS','PipeWorks Keystone connector','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002339','Zz Keystone → Zz LinkMesh','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002328','00000000-0000-4000-8000-000000002328','iPaaS','LinkMesh Keystone connector','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002360','Zz Keystone Financials → Zz LinkMesh','00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002328','00000000-0000-4000-8000-000000002328','iPaaS','LinkMesh Keystone Financials connector','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "claims" ("id","integration_id","data_object_id","direction","origin","created_at","updated_at") VALUES
  -- …30 SiteCam → Keystone: photos.
  ('00000000-0000-4000-8000-000000002340','00000000-0000-4000-8000-000000002330','fc631005-5da7-562b-83f9-30ff697c8643','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …31 LedgerLine: invoices-payments, budgets.
  ('00000000-0000-4000-8000-000000002341','00000000-0000-4000-8000-000000002331','d302efc3-4443-56a2-b803-3de64db60393','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002342','00000000-0000-4000-8000-000000002331','32a8cbf5-7bde-5fea-ada9-4ae7a3dea1eb','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …32 Closeout Hub: punch-lists, change-orders.
  ('00000000-0000-4000-8000-000000002343','00000000-0000-4000-8000-000000002332','e9f15d64-0b81-5c69-a51e-422a2cee3714','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002344','00000000-0000-4000-8000-000000002332','94eec696-7e24-5141-a654-27d79aeec1ef','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …33 CrewBook: directory-contacts, projects (platform-wide only).
  ('00000000-0000-4000-8000-000000002345','00000000-0000-4000-8000-000000002333','da30093b-e634-5687-84ed-bdb2addeb8aa','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002346','00000000-0000-4000-8000-000000002333','d0a80355-d3b7-5a7c-8e35-7246437edf68','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …35 the sibling handoff: change-orders.
  ('00000000-0000-4000-8000-000000002347','00000000-0000-4000-8000-000000002335','94eec696-7e24-5141-a654-27d79aeec1ef','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …36 FlowBridge: budgets. …37 SyncRail: projects (platform-wide only). …38 PipeWorks
  -- has none.
  ('00000000-0000-4000-8000-000000002361','00000000-0000-4000-8000-000000002336','32a8cbf5-7bde-5fea-ada9-4ae7a3dea1eb','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002362','00000000-0000-4000-8000-000000002337','d0a80355-d3b7-5a7c-8e35-7246437edf68','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …39 LinkMesh on Keystone, and …60 LinkMesh on Financials: commitments.
  ('00000000-0000-4000-8000-000000002363','00000000-0000-4000-8000-000000002339','d095ecd1-21e2-5610-b653-b643d2be68ff','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002364','00000000-0000-4000-8000-000000002360','d095ecd1-21e2-5610-b653-b643d2be68ff','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "attestations" ("id","claim_id","source","asserted","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002350','00000000-0000-4000-8000-000000002340','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002351','00000000-0000-4000-8000-000000002341','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002352','00000000-0000-4000-8000-000000002342','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002353','00000000-0000-4000-8000-000000002343','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002354','00000000-0000-4000-8000-000000002344','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002355','00000000-0000-4000-8000-000000002345','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002356','00000000-0000-4000-8000-000000002346','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002357','00000000-0000-4000-8000-000000002347','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002371','00000000-0000-4000-8000-000000002361','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002372','00000000-0000-4000-8000-000000002362','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002373','00000000-0000-4000-8000-000000002363','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002374','00000000-0000-4000-8000-000000002364','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- ── Connector-delivered pairs (AECI-2407) ──────────────────────────────────────
-- Two Sync Services and three partners. The header maps each pair to its outcome.
INSERT INTO "products" ("id","slug","name","description","website","product_role","integration_count","review_count","research_status","promotion_status","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002313','fixture-relaysync','Zz RelaySync','Fixture Sync Service: finished syncs between Keystone and accounting and field tools.','https://example.com/fixture-relaysync','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002314','fixture-tallybridge','Zz TallyBridge','Fixture Sync Service: finished syncs between Keystone and cost tools.','https://example.com/fixture-tallybridge','connector',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002315','fixture-punchpro','Zz PunchPro','Fixture partner: punch list tracking.','https://example.com/fixture-punchpro','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002316','fixture-fieldsnap','Zz FieldSnap','Fixture partner: field photo reports.','https://example.com/fixture-fieldsnap','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002317','fixture-costledger','Zz CostLedger','Fixture partner: job cost and commitments.','https://example.com/fixture-costledger','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002290','fixture-bidbook','Zz BidBook','Fixture partner: bid and budget tracking. Its id sorts below Keystone''s.','https://example.com/fixture-bidbook','application',0,0,'done','promoted','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("slug") DO UPDATE SET
  "name" = excluded."name",
  "description" = excluded."description",
  "website" = excluded."website",
  "product_role" = excluded."product_role",
  "research_status" = excluded."research_status",
  "promotion_status" = excluded."promotion_status",
  "created_at" = excluded."created_at"
  WHERE ("products"."name", "products"."description", "products"."website", "products"."product_role", "products"."research_status", "products"."promotion_status", "products"."created_at") IS DISTINCT FROM (excluded."name", excluded."description", excluded."website", excluded."product_role", excluded."research_status", excluded."promotion_status", excluded."created_at");

INSERT INTO "product_vendors" ("product_id","vendor_id","is_primary","created_at") VALUES
  ('00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002314','00000000-0000-4000-8000-000000002302',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002315','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002316','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002317','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002290','00000000-0000-4000-8000-000000002301',true,'2020-01-01T00:00:00.000Z')
ON CONFLICT DO NOTHING;

UPDATE products SET connector_kind = 'sync_service'
  WHERE id IN ('00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002314');

-- …65: Quality & Safety's own native row to FieldSnap. It does not hide …2405.
INSERT INTO "integrations" ("id","name","source_product_id","target_product_id","mechanism_kind","mechanism_name","direction","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002365','Zz Keystone Quality & Safety → Zz FieldSnap','00000000-0000-4000-8000-000000002311','00000000-0000-4000-8000-000000002316','native','Native integration','a_to_b','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- Canonical order: product_a_id < product_b_id (a CHECK). The Keystone family ids
-- (…10 to …12) sort before every partner id but one, so the family record is A, except
-- in …2450: Zz BidBook (…2290) sorts below Keystone, so Keystone is B there. That pair
-- exercises the lane's slot-B statement. `direction` is in the A/B frame.
INSERT INTO "connector_evidenced_pairs" ("id","connector_product_id","product_a_id","product_b_id","name","mechanism_name","direction","maintained_by","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002400','00000000-0000-4000-8000-000000002314','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002321','Zz Keystone to Zz LedgerLine ERP by Zz TallyBridge','TallyBridge sync','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002401','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002323','Zz Keystone to Zz CrewBook by Zz RelaySync','RelaySync sync','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002402','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002324','Zz Keystone to Zz DocuVault by Zz RelaySync','RelaySync sync','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002403','00000000-0000-4000-8000-000000002314','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002315','Zz Keystone to Zz PunchPro by Zz TallyBridge','TallyBridge sync','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002404','00000000-0000-4000-8000-000000002314','00000000-0000-4000-8000-000000002311','00000000-0000-4000-8000-000000002315','Zz Keystone Quality & Safety to Zz PunchPro by Zz TallyBridge','TallyBridge sync','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002405','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002316','Zz FieldSnap to Zz Keystone by Zz RelaySync','RelaySync sync','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002406','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002317','Zz Keystone to Zz CostLedger by Zz RelaySync','RelaySync sync','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002407','00000000-0000-4000-8000-000000002314','00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002317','Zz Keystone Financials to Zz CostLedger by Zz TallyBridge','TallyBridge sync','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002408','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002320','Zz SiteCam to Zz Keystone Financials by Zz RelaySync','RelaySync sync','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002409','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002321','Zz Keystone to Zz LedgerLine ERP by Zz RelaySync','RelaySync sync','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002450','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002290','00000000-0000-4000-8000-000000002310','Zz BidBook to Zz Keystone by Zz RelaySync','RelaySync sync','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- …2409 is vetoed: Zz Keystone Software removed it from Keystone (§11e). The removal row
-- and the pair's stamp, as the veto route writes them in one batch.
INSERT INTO "sync_service_pair_vetoes" ("id","evidenced_pair_id","connector_product_id","product_a_id","product_b_id","vendor_id","vendor_name","reason","reason_code","filed_at","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002430','00000000-0000-4000-8000-000000002409','00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002321','00000000-0000-4000-8000-000000002300','Zz Keystone Software','We have not authorised it for our product','not_authorised','2020-01-02T00:00:00.000Z','2020-01-02T00:00:00.000Z','2020-01-02T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;
UPDATE connector_evidenced_pairs SET vetoed_at = '2020-01-02T00:00:00.000Z'
  WHERE id = '00000000-0000-4000-8000-000000002409';

INSERT INTO "claims" ("id","connector_evidenced_pair_id","data_object_id","direction","origin","created_at","updated_at") VALUES
  -- …2400 LedgerLine by TallyBridge: budgets.
  ('00000000-0000-4000-8000-000000002410','00000000-0000-4000-8000-000000002400','32a8cbf5-7bde-5fea-ada9-4ae7a3dea1eb','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2401 CrewBook: projects (platform-wide only). …2402 DocuVault has none.
  ('00000000-0000-4000-8000-000000002411','00000000-0000-4000-8000-000000002401','d0a80355-d3b7-5a7c-8e35-7246437edf68','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2403 and …2404 PunchPro by TallyBridge: punch-lists.
  ('00000000-0000-4000-8000-000000002412','00000000-0000-4000-8000-000000002403','e9f15d64-0b81-5c69-a51e-422a2cee3714','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002413','00000000-0000-4000-8000-000000002404','e9f15d64-0b81-5c69-a51e-422a2cee3714','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2405 FieldSnap by RelaySync: photos.
  ('00000000-0000-4000-8000-000000002414','00000000-0000-4000-8000-000000002405','fc631005-5da7-562b-83f9-30ff697c8643','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2406 and …2407 CostLedger: commitments.
  ('00000000-0000-4000-8000-000000002415','00000000-0000-4000-8000-000000002406','d095ecd1-21e2-5610-b653-b643d2be68ff','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002416','00000000-0000-4000-8000-000000002407','d095ecd1-21e2-5610-b653-b643d2be68ff','both','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2408 SiteCam to Financials by RelaySync: photos.
  ('00000000-0000-4000-8000-000000002417','00000000-0000-4000-8000-000000002408','fc631005-5da7-562b-83f9-30ff697c8643','b_to_a','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2409 the vetoed pair: invoices-payments, which Financials holds.
  ('00000000-0000-4000-8000-000000002418','00000000-0000-4000-8000-000000002409','d302efc3-4443-56a2-b803-3de64db60393','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  -- …2450 BidBook to Keystone by RelaySync: budgets. Keystone is slot B.
  ('00000000-0000-4000-8000-000000002451','00000000-0000-4000-8000-000000002450','32a8cbf5-7bde-5fea-ada9-4ae7a3dea1eb','a_to_b','aeci','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "attestations" ("id","claim_id","source","asserted","created_at","updated_at") VALUES
  ('00000000-0000-4000-8000-000000002420','00000000-0000-4000-8000-000000002410','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002421','00000000-0000-4000-8000-000000002411','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002422','00000000-0000-4000-8000-000000002412','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002423','00000000-0000-4000-8000-000000002413','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002424','00000000-0000-4000-8000-000000002414','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002425','00000000-0000-4000-8000-000000002415','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002426','00000000-0000-4000-8000-000000002416','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002427','00000000-0000-4000-8000-000000002417','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002428','00000000-0000-4000-8000-000000002418','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000002452','00000000-0000-4000-8000-000000002451','aeci',true,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')
ON CONFLICT ("id") DO NOTHING;

-- The stored counts, by the live rule (`integrationCountSql` in recompute-counts.ts):
-- live integrations where the product is an endpoint, plus live evidenced pairs.
-- `src/test/seed-data-quality.spec.ts` checks the seed against the rule.
UPDATE products SET integration_count =
    (SELECT COUNT(*) FROM integrations i
      WHERE (i.source_product_id = products.id OR i.target_product_id = products.id)
        AND i.retired_at IS NULL AND i.vetoed_at IS NULL)
  + (SELECT COUNT(*) FROM connector_evidenced_pairs e
      WHERE (e.product_a_id = products.id OR e.product_b_id = products.id
             OR e.connector_product_id = products.id)
        AND e.retired_at IS NULL AND e.vetoed_at IS NULL)
  WHERE id IN (
    '00000000-0000-4000-8000-000000002310','00000000-0000-4000-8000-000000002311',
    '00000000-0000-4000-8000-000000002312','00000000-0000-4000-8000-000000002320',
    '00000000-0000-4000-8000-000000002321','00000000-0000-4000-8000-000000002322',
    '00000000-0000-4000-8000-000000002323','00000000-0000-4000-8000-000000002324',
    '00000000-0000-4000-8000-000000002325','00000000-0000-4000-8000-000000002326',
    '00000000-0000-4000-8000-000000002327','00000000-0000-4000-8000-000000002328',
    '00000000-0000-4000-8000-000000002313','00000000-0000-4000-8000-000000002314',
    '00000000-0000-4000-8000-000000002315','00000000-0000-4000-8000-000000002316',
    '00000000-0000-4000-8000-000000002317','00000000-0000-4000-8000-000000002290');
