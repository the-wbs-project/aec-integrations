-- Fixture seed: an idempotent upsert, like the real reference seeds.
INSERT INTO "taxonomy_terms" ("id", "slug", "name", "updated_at") VALUES
  ('00000000-0000-5000-8000-000000000001', 'architecture', 'Architecture', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('00000000-0000-5000-8000-000000000002', 'estimating', 'Estimating', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT ("slug") DO UPDATE SET "name" = excluded."name", "updated_at" = excluded."updated_at";
