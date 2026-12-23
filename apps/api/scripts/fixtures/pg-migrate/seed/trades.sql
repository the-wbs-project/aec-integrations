-- Fixture seed.
INSERT INTO "taxonomy_trades" ("id", "slug", "name", "aliases") VALUES
  ('00000000-0000-5000-8000-000000000021', 'concrete', 'Concrete', '["Flatwork"]')
ON CONFLICT ("slug") DO UPDATE SET "name" = excluded."name", "aliases" = excluded."aliases";
