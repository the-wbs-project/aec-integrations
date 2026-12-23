-- Fixture seed: two statements in one file, run in one transaction.
INSERT INTO "data_objects" ("id", "slug", "name") VALUES
  ('00000000-0000-5000-8000-000000000011', 'rfi', 'RFI')
ON CONFLICT ("slug") DO UPDATE SET "name" = excluded."name";
INSERT INTO "data_objects" ("id", "slug", "name") VALUES
  ('00000000-0000-5000-8000-000000000012', 'submittal', 'Submittal')
ON CONFLICT ("slug") DO UPDATE SET "name" = excluded."name";
