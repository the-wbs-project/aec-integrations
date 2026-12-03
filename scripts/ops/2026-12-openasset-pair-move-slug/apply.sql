-- AECI-2348: rewrite the one integration_endpoint_moves row that still names the retired
-- product slug `openasset-connector`. AECI-1574 renamed the product to `openasset-source`
-- on 2026-11-10, before AECI-1960 taught `ops:rename-slug` to rewrite move rows. Until
-- this runs, /products/openasset-connector/integrations/procore-project-management 301s to
-- an empty, noindex pair page instead of the integration's current pair.
-- Run against PRODUCTION only, per README.md. Not a migration: the row exists only there.
--
-- Safe to run twice. The audit row is written first and only while the old row is still
-- there, then the UPDATE is keyed on the full primary key and the old slug. A second run
-- matches nothing and writes nothing.
--
-- The pair stays canonical (a < b): 'openasset-source' < 'procore-project-management'.
-- The audit row reuses `product.updated` with `metadata.endpoint_moves`, the shape
-- `ops:rename-slug` writes for the same rewrite (apps/api/src/lib/rename-slug.ts).

INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, before_state, after_state, metadata, vendor_id, product_id, created_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  'system', 'product.updated', 'product', '3ddbf0dc-70c1-4f8f-a3fc-b85ef7deeaa2',
  '{"endpoint_move":{"integration_id":"fe24c729-3320-4ac3-b2b4-822f9c5ff9fa","from_slugs":["openasset-connector","procore-project-management"]}}',
  '{"endpoint_move":{"integration_id":"fe24c729-3320-4ac3-b2b4-822f9c5ff9fa","from_slugs":["openasset-source","procore-project-management"]}}',
  '{"source":"ops","issue":"AECI-2348","script":"scripts/ops/2026-12-openasset-pair-move-slug/apply.sql","endpoint_moves":{"rewritten":1,"dropped":0}}',
  '9e20c13f-3bcd-4238-9a4a-b246cb8e8964', '3ddbf0dc-70c1-4f8f-a3fc-b85ef7deeaa2', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (
  SELECT 1 FROM integration_endpoint_moves
  WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
    AND from_product_a_slug = 'openasset-connector'
    AND from_product_b_slug = 'procore-project-management'
)
AND NOT EXISTS (
  SELECT 1 FROM integration_endpoint_moves
  WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
    AND from_product_a_slug = 'openasset-source'
    AND from_product_b_slug = 'procore-project-management'
);

UPDATE integration_endpoint_moves
SET from_product_a_slug = 'openasset-source'
WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
  AND from_product_a_slug = 'openasset-connector'
  AND from_product_b_slug = 'procore-project-management'
  AND NOT EXISTS (
    SELECT 1 FROM integration_endpoint_moves
    WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
      AND from_product_a_slug = 'openasset-source'
      AND from_product_b_slug = 'procore-project-management'
  );
