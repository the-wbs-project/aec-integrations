-- AECI-940: the dry-run count for the SPA entity backfill. One row per outcome for every
-- SPA row on a product or vendor page that names no entity yet: how many rows, their first
-- and last day. 'product' and 'vendor' rows are what backfill-products.sql and
-- backfill-vendors.sql would write. 'left NULL' rows name no product or vendor today (an
-- unknown, renamed or retracted slug, or a slug a product or vendor took after the view).
-- Only the exact page shapes are read: a sub-page or a trailing slash is not a product or
-- profile view.
-- After an --apply run, only 'left NULL' rows may remain.
SELECT CASE
         WHEN concrete_path LIKE '/products/_%'
          AND EXISTS (
                SELECT 1
                  FROM products AS p
                 WHERE p.slug = substr(page_views.concrete_path, 11)
                   AND p.created_at <= page_views.created_at
              )
           THEN 'product'
         WHEN concrete_path LIKE '/vendors/_%'
          AND EXISTS (
                SELECT 1
                  FROM vendors AS v
                 WHERE v.slug = substr(page_views.concrete_path, 10)
                   AND v.created_at <= page_views.created_at
              )
           THEN 'vendor'
         ELSE 'left NULL'
       END AS outcome,
       count(*) AS rows,
       substr(min(created_at), 1, 10) AS first_day,
       substr(max(created_at), 1, 10) AS last_day
  FROM page_views
 WHERE navigation = 'spa'
   AND product_id IS NULL
   AND vendor_id IS NULL
   AND (
         (concrete_path LIKE '/products/_%' AND strpos(substr(concrete_path, 11), '/') = 0)
         OR (concrete_path LIKE '/vendors/_%' AND strpos(substr(concrete_path, 10), '/') = 0)
       )
 GROUP BY outcome
 ORDER BY outcome;
