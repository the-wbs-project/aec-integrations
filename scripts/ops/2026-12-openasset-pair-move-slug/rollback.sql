-- AECI-2348 rollback: put `openasset-connector` back on the move row. Run only if
-- apply.sql must be undone. Writes its own audit row, once, only while the rewritten row
-- is there.

INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, before_state, after_state, metadata, vendor_id, product_id, created_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  'system', 'product.updated', 'product', '3ddbf0dc-70c1-4f8f-a3fc-b85ef7deeaa2',
  '{"endpoint_move":{"integration_id":"fe24c729-3320-4ac3-b2b4-822f9c5ff9fa","from_slugs":["openasset-source","procore-project-management"]}}',
  '{"endpoint_move":{"integration_id":"fe24c729-3320-4ac3-b2b4-822f9c5ff9fa","from_slugs":["openasset-connector","procore-project-management"]}}',
  '{"source":"ops","issue":"AECI-2348","script":"scripts/ops/2026-12-openasset-pair-move-slug/rollback.sql","endpoint_moves":{"rewritten":1,"dropped":0}}',
  '9e20c13f-3bcd-4238-9a4a-b246cb8e8964', '3ddbf0dc-70c1-4f8f-a3fc-b85ef7deeaa2', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (
  SELECT 1 FROM integration_endpoint_moves
  WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
    AND from_product_a_slug = 'openasset-source'
    AND from_product_b_slug = 'procore-project-management'
)
AND NOT EXISTS (
  SELECT 1 FROM integration_endpoint_moves
  WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
    AND from_product_a_slug = 'openasset-connector'
    AND from_product_b_slug = 'procore-project-management'
);

UPDATE integration_endpoint_moves
SET from_product_a_slug = 'openasset-connector'
WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
  AND from_product_a_slug = 'openasset-source'
  AND from_product_b_slug = 'procore-project-management'
  AND NOT EXISTS (
    SELECT 1 FROM integration_endpoint_moves
    WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'
      AND from_product_a_slug = 'openasset-connector'
      AND from_product_b_slug = 'procore-project-management'
  );
