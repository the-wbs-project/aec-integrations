-- AECI-2396: clear the names of deleted accounts from the audit record. Every row is kept.
-- Since AECI-2396 the erasure clears these values itself (auditNameErasure in
-- apps/api/src/routes/account.ts). This script does the same for accounts deleted before.
-- The keys must match AUDIT_NAME_KEYS in that file.
-- "Deleted" means no profiles row has the id. A live account is never touched.
-- Every JSON function is behind json_valid, so a malformed row is skipped, not an error.
-- Safe to run twice: the marker row needs at least one row to clear, and each UPDATE
-- matches only rows that still hold a name.

-- 1. One system audit row recording the scrub and how many rows it changed.
INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, metadata, created_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  'system', 'audit_log.names_scrubbed', 'audit_log', NULL,
  json_object('source', 'ops', 'issue', 'AECI-2396', 'script', 'scripts/ops/2026-12-audit-name-scrub/apply.sql', 'rows', n.c),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT count(*) AS c FROM audit_log a
  WHERE (a.entity_type = 'profile' AND a.entity_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = a.entity_id) AND ((CASE WHEN json_valid(a.before_state) THEN json_type(a.before_state, '$.display_name') END) = 'text' OR (CASE WHEN json_valid(a.after_state) THEN json_type(a.after_state, '$.display_name') END) = 'text' OR (CASE WHEN json_valid(a.metadata) THEN json_type(a.metadata, '$.seatName') END) = 'text'))
    OR (a.action = 'vendor_claim.granted' AND (CASE WHEN json_valid(a.metadata) THEN json_extract(a.metadata, '$.seat_user_id') END) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = (CASE WHEN json_valid(a.metadata) THEN json_extract(a.metadata, '$.seat_user_id') END)) AND ((CASE WHEN json_valid(a.before_state) THEN json_type(a.before_state, '$.seat_display_name') END) = 'text' OR (CASE WHEN json_valid(a.after_state) THEN json_type(a.after_state, '$.seat_display_name') END) = 'text'))
) AS n
WHERE n.c > 0;

-- 2. Rows about a deleted profile: display_name in either state, seatName in metadata.
UPDATE audit_log
SET
  before_state = CASE WHEN json_valid(before_state) THEN json_replace(before_state, '$.display_name', NULL) ELSE before_state END,
  after_state = CASE WHEN json_valid(after_state) THEN json_replace(after_state, '$.display_name', NULL) ELSE after_state END,
  metadata = CASE WHEN json_valid(coalesce(metadata, '{}')) THEN json_replace(json_set(coalesce(metadata, '{}'), '$.names_cleared', 'AECI-2396'), '$.seatName', NULL) ELSE metadata END
WHERE entity_type = 'profile' AND entity_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = audit_log.entity_id)
  AND ((CASE WHEN json_valid(before_state) THEN json_type(before_state, '$.display_name') END) = 'text' OR (CASE WHEN json_valid(after_state) THEN json_type(after_state, '$.display_name') END) = 'text' OR (CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.seatName') END) = 'text');

-- 3. Claim grants whose seat is a deleted profile: seat_display_name in either state.
UPDATE audit_log
SET
  before_state = CASE WHEN json_valid(before_state) THEN json_replace(before_state, '$.seat_display_name', NULL) ELSE before_state END,
  after_state = CASE WHEN json_valid(after_state) THEN json_replace(after_state, '$.seat_display_name', NULL) ELSE after_state END,
  metadata = CASE WHEN json_valid(coalesce(metadata, '{}')) THEN json_set(coalesce(metadata, '{}'), '$.names_cleared', 'AECI-2396') ELSE metadata END
WHERE action = 'vendor_claim.granted' AND (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.seat_user_id') END) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = (CASE WHEN json_valid(audit_log.metadata) THEN json_extract(audit_log.metadata, '$.seat_user_id') END))
  AND ((CASE WHEN json_valid(before_state) THEN json_type(before_state, '$.seat_display_name') END) = 'text' OR (CASE WHEN json_valid(after_state) THEN json_type(after_state, '$.seat_display_name') END) = 'text');
