-- AECI-940: name the product on in-app (SPA) views of a product page written before ingest
-- did (Chris's ruling of 2026-12-16). One id range per run: run.sh replaces __LO__ and
-- __HI__ and walks the table in ranges of 50,000 ids, so each run reads at most that many
-- rows by primary key.
-- The lookup is ingest's (`resolveEntityBySlug` in apps/api/src/lib/page-view-ingest.ts):
-- `products.slug` only, no `slug_redirects`. A slug that names no product today is left
-- NULL, as ingest stores it. One guard ingest does not need: the product must have existed
-- when the view was written, so an old view never lands on a product that later took its
-- slug. spa-entity-backfill.spec.ts runs this file and fails CI if it drifts.
UPDATE page_views
   SET product_id = (
         SELECT p.id
           FROM products AS p
          WHERE p.slug = substr(page_views.concrete_path, 11)
            AND p.created_at <= page_views.created_at
       )
 WHERE id > __LO__
   AND id <= __HI__
   AND navigation = 'spa'
   AND product_id IS NULL
   AND vendor_id IS NULL
   AND concrete_path LIKE '/products/_%'
   AND strpos(substr(concrete_path, 11), '/') = 0
   AND EXISTS (
         SELECT 1
           FROM products AS p
          WHERE p.slug = substr(page_views.concrete_path, 11)
            AND p.created_at <= page_views.created_at
       );
