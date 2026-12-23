-- AECI-940: name the vendor on in-app (SPA) views of a vendor profile page written before
-- ingest did (Chris's ruling of 2026-12-16). The vendor twin of backfill-products.sql:
-- the same id range, the same lookup rule (`vendors.slug` only, no `slug_redirects`), the
-- same created_at guard. spa-entity-backfill.spec.ts runs this file.
UPDATE page_views
   SET vendor_id = (
         SELECT v.id
           FROM vendors AS v
          WHERE v.slug = substr(page_views.concrete_path, 10)
            AND v.created_at <= page_views.created_at
       )
 WHERE id > __LO__
   AND id <= __HI__
   AND navigation = 'spa'
   AND product_id IS NULL
   AND vendor_id IS NULL
   AND concrete_path LIKE '/vendors/_%'
   AND strpos(substr(concrete_path, 10), '/') = 0
   AND EXISTS (
         SELECT 1
           FROM vendors AS v
          WHERE v.slug = substr(page_views.concrete_path, 10)
            AND v.created_at <= page_views.created_at
       );
