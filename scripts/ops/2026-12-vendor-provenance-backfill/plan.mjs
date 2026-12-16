// The vendor-provenance backfill's one definition (AECI-1912). It fills the two durable
// stores from the audit history, by the rules the audit readers in
// `apps/api/src/routes/vendor-removal-election.ts` and `apps/api/src/lib/brand-asset-removal.ts`
// applied until AECI-2333 removed them. `run.mjs` runs it. `apps/api/src/lib/vendor-provenance-backfill.spec.ts`
// runs it for real against the migrations.
//
// The logo inventory is filled in SQL, with `INSERT OR IGNORE`. The text hashes are not:
// D1 has no SHA function, so the SQL lists each authored value and `run.mjs` hashes it.
// Every write only fills what is missing, so a re-run, or a run after live writes, is safe.

const VENDOR_WRITE = `json_extract(a.metadata, '$.source') = 'vendor-portal'`;

/** The shape `LogoPathSchema` accepts: `/api/logos/` and 64 lowercase hex characters.
 *  D1 rejects a long GLOB pattern, so the test is the length, the prefix, and a short
 *  GLOB that no non-hex character may match. */
const LOGO_PATH_MATCHES = `length(path) = 75 AND substr(path, 1, 11) = '/api/logos/' AND substr(path, 12) NOT GLOB '*[^0-9a-f]*'`;

/** Each `(vendor_id, path)` pair a vendor seat saved, from the audit history and the
 *  current records. Wrapped so the GLOB applies once to every source. */
const LOGO_SOURCES = [
  // Profile saves: the vendor is the entity.
  `SELECT a.entity_id AS vendor_id, json_extract(a.after_state, '$.logoUrl') AS path FROM audit_log a WHERE a.entity_type = 'vendor' AND a.action = 'vendor.updated' AND ${VENDOR_WRITE}`,
  // Product saves name the saving vendor in their metadata.
  `SELECT json_extract(a.metadata, '$.vendorId') AS vendor_id, json_extract(a.after_state, '$.logoUrl') AS path FROM audit_log a WHERE a.entity_type = 'product' AND a.action = 'product.updated' AND ${VENDOR_WRITE}`,
  // A logo the vendor had set, replaced by any later write. The before-state says so.
  `SELECT a.entity_id AS vendor_id, json_extract(a.before_state, '$.logoUrl') AS path FROM audit_log a WHERE a.entity_type = 'vendor' AND json_extract(a.before_state, '$.logoSource') = 'vendor'`,
  `SELECT pv.vendor_id AS vendor_id, json_extract(a.before_state, '$.logoUrl') AS path FROM audit_log a JOIN product_vendors pv ON pv.product_id = a.entity_id WHERE a.entity_type = 'product' AND json_extract(a.before_state, '$.logoSource') = 'vendor'`,
  // Logos a vendor holds now, including one set on a product it created.
  `SELECT id AS vendor_id, logo_url AS path FROM vendors WHERE logo_source = 'vendor'`,
  `SELECT pv.vendor_id AS vendor_id, p.logo_url AS path FROM products p JOIN product_vendors pv ON pv.product_id = p.id WHERE p.logo_source = 'vendor'`,
];

/** D1 caps a compound SELECT at five terms (local SQLite allows 500), so the six sources
 *  run as two nested compounds of three. Each nested compound counts on its own. */
const LOGO_UNION = [LOGO_SOURCES.slice(0, 3), LOGO_SOURCES.slice(3)]
  .map((group) => `SELECT vendor_id, path FROM (${group.join(' UNION ALL ')})`)
  .join(' UNION ALL ');

const LOGO_ROWS = `SELECT DISTINCT vendor_id, path FROM (${LOGO_UNION}) WHERE vendor_id IS NOT NULL AND ${LOGO_PATH_MATCHES}`;

/** The dry-run SELECT for the logo inventory. */
export const logoProjectionSql = `SELECT COUNT(*) AS would_write FROM (${LOGO_ROWS}) s WHERE NOT EXISTS (SELECT 1 FROM vendor_logo_uploads u WHERE u.vendor_id = s.vendor_id AND u.path = s.path);`;

/** The logo inventory write. */
export const logoInsertSql = `INSERT OR IGNORE INTO vendor_logo_uploads (vendor_id, path) ${LOGO_ROWS};`;

/** The four authored text columns: the SQL column (and hash key), the audit diff key, and
 *  whether a vendor create counts. Matches `AUTHORED_COLUMNS` in the removal election. */
export const TEXT_COLUMNS = [
  { column: 'description', key: 'description', created: true },
  { column: 'summary', key: 'summary', created: true },
  { column: 'tool_integrations_url', key: 'toolIntegrationsUrl', created: false },
  { column: 'api_docs_url', key: 'apiDocsUrl', created: false },
];

/**
 * The products whose stored `column` a vendor wrote and nobody has changed since, and
 * that have no hash for it yet. The newest vendor save that touched the field decides, as
 * in the audit reader. A vendor create counts for the description and summary only when
 * no later write of any kind touched the field. The audit reader also counts it after an
 * AECi rewrite, which is the bug the stored hash fixes. `updated_at` comes back so the
 * write can refuse a row that changed after this read.
 */
export function authoredTextSql({ column, key, created }) {
  const latestVendorSave = `(SELECT a.after_state FROM audit_log a WHERE a.entity_type = 'product' AND a.entity_id = p.id AND a.actor_type = 'user' AND a.action = 'product.updated' AND ${VENDOR_WRITE} AND json_type(a.after_state, '$.${key}') IS NOT NULL ORDER BY a.created_at DESC, a.id DESC LIMIT 1)`;
  const byCreate = created
    ? ` OR (${latestVendorSave} IS NULL AND EXISTS (SELECT 1 FROM audit_log a, json_each(a.after_state, '$.fields') f WHERE a.entity_type = 'product' AND a.entity_id = p.id AND a.action = 'product.created' AND ${VENDOR_WRITE} AND f.value = '${column}' AND NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.entity_type = 'product' AND b.entity_id = p.id AND b.created_at >= a.created_at AND b.id != a.id AND json_type(b.after_state, '$.${key}') IS NOT NULL)))`
    : '';
  return `SELECT p.id AS id, p.${column} AS value, p.updated_at AS updated_at FROM products p WHERE p.${column} IS NOT NULL AND json_extract(COALESCE(p.vendor_authored_hashes, '{}'), '$.${column}') IS NULL AND (json_extract(${latestVendorSave}, '$.${key}') = p.${column}${byCreate});`;
}

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** One product's hash write. It fills a missing key only, and only while the row is the
 *  one that was read. */
export function hashUpdateSql(column, row, hash) {
  return `UPDATE products SET vendor_authored_hashes = json_set(COALESCE(vendor_authored_hashes, '{}'), '$.${column}', ${quote(hash)}) WHERE id = ${quote(row.id)} AND updated_at = ${quote(row.updated_at)} AND json_extract(COALESCE(vendor_authored_hashes, '{}'), '$.${column}') IS NULL;`;
}
