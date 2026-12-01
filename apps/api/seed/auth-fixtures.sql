-- Auth fixtures for local + CI e2e (AECI-235).
--
-- Seeds the D1 `profiles` row for the e2e test user so a real minted Supabase
-- session authorizes against the API Worker's requireAuth / requireAdmin guards,
-- which re-read `profiles.role` from D1 on every request (`apps/api/src/lib/authz.ts`).
-- The e2e D1 otherwise has ZERO profiles (taxonomy/catalog/phase2-fixtures seed
-- none; seed-reviews is anonymous), so a hydrated render of /admin* (and /account)
-- in `authed-console.spec.ts` would 401/404 without this row.
--
-- No `auth.users` row is needed — under ADR 0016 `profiles.id` is a plain text PK
-- in D1, keyed by convention to the Supabase `auth.users.id` (the JWT `sub`). The
-- id below is the Supabase user id for the e2e test user `test@thewbsproject.com`
-- (`SUPABASE_TEST_USER_EMAIL`); it MUST match the `sub` that account's
-- password-grant JWT carries — re-mint and update it here if the account is ever
-- recreated (decode `sub` via `apps/web/scripts/mint-dev-session.mjs`). The user is
-- seeded as `admin` so one session covers all four gated pages (admin is also an
-- authed user, so /account and the review form render too).
--
-- Idempotent: an upsert on the text PK. Applied via `pnpm db:seed:auth:local`
-- (part of `db:seed:local`, run by `dev:bound`). created_at/updated_at are NOT NULL
-- with no DB default, so they are set explicitly; the role/flag columns use defaults.
--
-- AECI-2068: never `INSERT OR REPLACE` here. A replace deletes the row and inserts a
-- new one, so every `ON DELETE SET NULL` reference to the profile goes NULL on a
-- re-seed: the seeded reviews lose their `reviewer_id` and `/account` shows none.
-- `ON CONFLICT DO UPDATE` keeps the row, so those links survive. It resets only the
-- columns this file names; anything else on the profile keeps its value.
INSERT INTO "profiles" ("id", "display_name", "role", "created_at", "updated_at") VALUES
  ('519f1e77-6e60-440e-81a9-3354d06be0b6', 'E2E Test Admin (test@thewbsproject.com)', 'admin', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT("id") DO UPDATE SET
    "display_name" = excluded."display_name", "role" = excluded."role", "updated_at" = excluded."updated_at";

-- AECI-522 — the `vendor_admin` persona for `vendor-dashboard.spec.ts`. Seats a
-- `role='vendor_admin'` profile with a NON-NULL `vendor_id` so `requireVendor()`
-- authorizes it (a null vendor_id is a 403 — the half-granted-seat case). The
-- `vendor_id` points at the fixture vendor `...061` (`fixture-procore-technologies`,
-- verified) seeded by `phase2-fixtures.sql`, which runs BEFORE this file in
-- `db:seed:local` (so the FK resolves) and carries a `product_vendors` link to
-- product `...062` (`fixture-procore`) — giving `GET /api/vendor/me` an owned
-- product and `PATCH /api/vendor/products/:id` a target.
--
-- The `id` below is the real Supabase `sub` of the vendor test account
-- (`SUPABASE_VENDOR_TEST_USER_EMAIL`); the API re-reads `profiles.role`/`vendor_id`
-- from D1 per request, so this row is what authorizes the minted vendor session. If
-- that account is ever recreated, re-mint and update the id to the new `sub` (decode
-- via `apps/web/scripts/mint-dev-session.mjs`). The vendor spec still skips-green
-- until the `SUPABASE_VENDOR_TEST_USER_*` creds are present (GH secrets in CI,
-- `apps/web/.dev.vars` locally). Single-valued role/vendor per §8.3(3): one vendor
-- per account, distinct from the admin persona above.
INSERT INTO "profiles" ("id", "display_name", "role", "vendor_id", "created_at", "updated_at") VALUES
  ('e1a8f812-b123-4b4a-8d3f-e1e76822a1df', 'E2E Test Vendor (vendor@thewbsproject.com)', 'vendor_admin', '00000000-0000-4000-8000-000000000061', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT("id") DO UPDATE SET
    "display_name" = excluded."display_name", "role" = excluded."role",
    "vendor_id" = excluded."vendor_id", "updated_at" = excluded."updated_at";

-- AECI-1415: a seated vendor is an OWNED vendor (`vendors.owned_at`, ADR 0042). The
-- claim grant stamps it in production. Seeding the seat directly skips the grant, so
-- the stamp is set here, or promote would still write the seeded vendor's rows.
UPDATE "vendors" SET "owned_at" = COALESCE("owned_at", strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  WHERE "id" = '00000000-0000-4000-8000-000000000061';
