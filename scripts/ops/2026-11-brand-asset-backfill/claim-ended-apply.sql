-- AECI-1618. Backfills `claim_ended_at` for owned vendors with no unbanned seat. Review
-- claim-ended-dry-run.sql first. Run after migration 0105, once per environment.
-- Idempotent: it only touches a vendor whose claim has no end date.
--
-- The audit row comes first because the guard reads the column the UPDATE fills. The
-- products go before the vendor for the same reason. `updated_at` moves on both, so the
-- nightly Algolia sync sees the flip.
-- Run order and commands: README.md. Run sourced-logo-apply.sql BEFORE claim-ended-apply.sql.

INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, vendor_id, before_state, after_state, metadata, created_at)
SELECT gen_random_uuid()::text,
  'system', 'vendor.claim_ended', 'vendor', v.id, v.id,
  jsonb_build_object('claim_ended_at', NULL),
  jsonb_build_object('claim_ended_at', COALESCE(
    (SELECT max(a.created_at) FROM audit_log a
      WHERE a.action = 'vendor_claim.seat_revoked' AND a.vendor_id = v.id),
    to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))),
  jsonb_build_object('source', 'ops:backfill-claim-ended', 'vendorId', v.id, 'cause', 'backfill'),
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM vendors v
WHERE v.owned_at IS NOT NULL AND v.claim_ended_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM profiles s
    WHERE s.vendor_id = v.id AND s.role = 'vendor_admin' AND s.banned_at IS NULL);

UPDATE products SET updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE id IN (
  SELECT pv.product_id FROM product_vendors pv
  JOIN vendors v ON v.id = pv.vendor_id
  WHERE v.owned_at IS NOT NULL AND v.claim_ended_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM profiles s
      WHERE s.vendor_id = v.id AND s.role = 'vendor_admin' AND s.banned_at IS NULL)
);

UPDATE vendors AS v SET
  claim_ended_at = COALESCE(
    (SELECT max(a.created_at) FROM audit_log a
      WHERE a.action = 'vendor_claim.seat_revoked' AND a.vendor_id = v.id),
    to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE v.owned_at IS NOT NULL AND v.claim_ended_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM profiles s
    WHERE s.vendor_id = v.id AND s.role = 'vendor_admin' AND s.banned_at IS NULL);
