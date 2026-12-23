//
// vendor-held.mjs — "is this delivered-tier row the vendor's, not AECi's?" for the
// ops lanes (AECI-1005 / ADR 0035).
//
// Pure, dependency-free, no I/O. Imported by the retraction consumer (this directory)
// and by the strand audit's `classify.mjs`, and tested from
// `apps/api/src/test/vendor-held.spec.ts`, which also pins it against the API
// Worker's own `isVendorHeld` in `apps/api/src/lib/integration-claims.ts`.
// `scripts/ops/**` cannot import TypeScript, so this is a deliberate second copy of a
// two-clause rule, and the spec is what keeps the two copies equal.
//
// ─── THE RULE ────────────────────────────────────────────────────────────────
//
// A row is VENDOR-HELD when either:
//   - `claimed_at IS NOT NULL` — its owner claimed it (or AECi approved an
//     owner-unknown claim). From then on promote writes nothing to it; or
//   - `origin = 'vendor'` — a vendor created it (AECI-1011). It never had an
//     upstream record at all.
//
// Every lane that treats "no upstream record points at this row" as "this row is an
// orphan" is wrong about a vendor-held row. The upstream record of a claimed row may
// be deleted or re-curated upstream without that being a ruling on the vendor's row,
// and a vendor-created row never had one. So:
//   - the strand audit must not report it as source-gone;
//   - the datatool prune must refuse to delete it, with no acknowledgment override;
//   - the retraction consumer must refuse, loudly, to delete it.
//
// ─── WHY THE COLUMNS ARE PROBED, NOT ASSUMED ─────────────────────────────────
//
// These tools run against DEPLOYED databases, and on D1 migrations `0044`
// (`integrations`) and `0049` (`connector_evidenced_pairs`, AECI-1088) reached each tier
// only when that tier was next deployed. A query that names `claimed_at` on a database
// without the column fails outright, which is "could not check" (exit 2). So the
// consumer reads the table's definition once and asks {@link vendorHeldColumnsSql} for a
// projection that degrades to `NULL` where a column is absent. A database without the
// columns cannot hold a claimed or vendor-created row, so the degraded answer is also
// the correct one.
//
// On Postgres (AECI-2636, DRAFT for AECI-2594) every tier starts from one baseline that
// has every column, so the probe always finds them. It stays because the specs pin the
// degraded path. Postgres keeps no `CREATE TABLE` text, so {@link pgTableDdlSql} builds
// one from `information_schema.columns`: each column quoted, then its type.
//
// ─── THE ALIAS IS QUOTED ─────────────────────────────────────────────────────
//
// Postgres folds an unquoted `AS claimedAt` to `claimedat`. {@link isVendorHeld} does not
// read that key, so an unquoted alias makes every vendor-held row read as AECi's and the
// consumer would delete it. Every camelCase alias in these lanes is quoted for the same
// reason. The projection matches `vendorHeldSelectSql` in
// `../2026-09-stranded-row-audit/pg-reader.mjs`, and `retraction-consumer-run.spec.ts`
// pins the two equal.

/** The two columns the rule reads. `integrations` gained them in migration 0044 and
 *  `connector_evidenced_pairs` in migration 0049 (AECI-1088). */
export const VENDOR_HELD_COLUMNS = ['claimed_at', 'origin'];

/** A plain table name, safe to inline as a quoted literal. */
const TABLE_NAME_RE = /^[a-z_][a-z0-9_]*$/;

function checkedTable(table) {
  if (!TABLE_NAME_RE.test(table)) throw new Error(`Not a plain table name: ${table}`);
  return table;
}

/**
 * The read that stands in for `sqlite_master.sql` on Postgres: one row whose `sql` is a
 * `CREATE TABLE` text built from `information_schema.columns`, each column quoted and
 * then its type. No row when the table does not exist. The same text the specs build
 * with `catalogDdl` (`apps/api/src/test/pg-catalog.ts`).
 */
export function pgTableDdlSql(table) {
  return (
    `SELECT 'CREATE TABLE "' || table_name || '" (' || ` +
    `string_agg('"' || column_name || '" ' || data_type, ', ' ORDER BY ordinal_position) || ')' AS "sql" ` +
    `FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${checkedTable(table)}' ` +
    `GROUP BY table_name`
  );
}

/** One row when `table` exists in the current schema, none otherwise. */
export function pgTableExistsSql(table) {
  return (
    `SELECT table_name AS "name" FROM information_schema.tables ` +
    `WHERE table_schema = current_schema() AND table_name = '${checkedTable(table)}'`
  );
}

/**
 * Does this `CREATE TABLE` text (from {@link pgTableDdlSql}, or SQLite's `sqlite_master.sql`)
 * declare `column`? Matches a quoted or bare identifier at a column-definition position
 * followed by a declared type, so a name inside a CHECK expression does not count.
 */
export function ddlHasColumn(ddl, column) {
  if (typeof ddl !== 'string') return false;
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A declared type must follow, which is what tells a column definition apart from
  // the same name inside a CHECK expression (`CHECK ("origin" IN …)`).
  return new RegExp(
    `[(,]\\s*[\`"\\[]?${escaped}[\`"\\]]?\\s+(text|integer|int|real|blob|numeric|boolean|bigint|smallint|jsonb|json|double|character|timestamp)\\b`,
    'i',
  ).test(ddl);
}

/**
 * The SELECT-list fragment that projects `claimed_at` and `origin` for table alias
 * `alias`, as `"claimedAt"` and `origin`, with `NULL` standing in for any column the
 * table does not have. The `"claimedAt"` alias is quoted: see the header.
 */
export function vendorHeldColumnsSql(alias, ddl) {
  const col = (name, as) =>
    ddlHasColumn(ddl, name) ? `${alias}.${name} AS ${as}` : `NULL AS ${as}`;
  return `${col('claimed_at', '"claimedAt"')}, ${col('origin', 'origin')}`;
}

/**
 * The DDL text out of a {@link pgTableDdlSql} read, or a THROW.
 *
 * An empty read is "could not check", never "no columns" (AECI-1005 review): falling
 * back to `''` would project NULL for both columns and silently switch the vendor-held
 * protection off for the whole run. Both scripts route a throw to exit 2.
 */
export function tableDdlOrThrow(rows, table) {
  const ddl = Array.isArray(rows) ? rows[0]?.sql : undefined;
  if (typeof ddl !== 'string' || ddl.trim() === '') {
    throw new Error(
      `could not read the table definition of \`${table}\` from information_schema, so the ` +
        'vendor-held protection cannot be checked. Refusing to continue.',
    );
  }
  return ddl;
}

/**
 * A WHERE-clause suffix that keeps a DELETE off vendor-held rows, or `''` when the
 * table predates its ownership migration (0044 for `integrations`, 0049 for
 * `connector_evidenced_pairs`), where no row can be vendor-held. The consumer puts
 * it in the DELETE itself, so a row claimed between the plan and the write survives,
 * and the verify step reports it as a leftover instead of confirming it.
 */
export function notVendorHeldSql(ddl) {
  return ddlHasColumn(ddl, 'claimed_at') && ddlHasColumn(ddl, 'origin')
    ? ` AND "claimed_at" IS NULL AND "origin" <> 'vendor'`
    : '';
}

const sqlText = (v) => `'${String(v).replace(/'/g, "''")}'`;

/** A random v4 uuid minted in SQL, one per row. `randomUuidV4` in `apps/api/src/db/dialect.ts`. */
const SQL_UUID = `gen_random_uuid()::text`;

/**
 * The private-thread detach for a claim delete (AECI-1542,
 * `STAGE_2_ATTESTATIONS_SPEC.md` §15.5), as two SQL statements to run in the delete's
 * batch, BEFORE the claims DELETE. Every thread on a claim in `claimScope` (a subquery)
 * is detached: `claim_id` NULLed and `anchor_snapshot` written from the claim. An open
 * thread also closes `claim_removed`, with one `thread.closed` audit row, written
 * first, and one `portal-thread-closed` notice per company (AECI-1548, §15.8), the
 * `notification.sent` row `threadClosedNoticeStatements` writes. `vendor_id`
 * (migration 0063) is safe to name, because this runs only where 0100 is. A closed
 * thread keeps its reason and gets no notice. The messages stay.
 *
 * `scripts/ops/**` cannot import TypeScript, so this is a deliberate copy of
 * `claimRemovedThreadDetachWhere` in `apps/api/src/lib/claim-thread-lifecycle.ts`.
 * `apps/api/src/test/vendor-held.spec.ts` runs it against the real migrations.
 * Only call it on a tier that has `claim_threads` (migration 0100): probe first.
 */
export function claimThreadDetachSql({ claimScope, now, metadata }) {
  // The `jsonb` builders `apps/api/src/lib/retract-product.ts` renders through the
  // dialect module: `jsonSet` is a `jsonb_set` chain, `jsonObject` is `jsonb_build_object`.
  const meta =
    `jsonb_set(jsonb_set(${sqlText(JSON.stringify(metadata ?? {}))}::jsonb, '{"claimId"}'::text[], ` +
    `to_jsonb(t.claim_id), true), '{"closedReason"}'::text[], to_jsonb('claim_removed'::text), true)`;
  return [
    `INSERT INTO audit_log (id, actor_id, actor_type, action, entity_type, entity_id, after_state, metadata, created_at) ` +
      `SELECT ${SQL_UUID}, NULL, 'system', 'thread.closed', 'claim_thread', t.id, ` +
      `jsonb_build_object('closedAt', ${sqlText(now)}::text, 'closedReason', 'claim_removed'::text), ${meta}, ${sqlText(now)} ` +
      `FROM claim_threads t WHERE t.claim_id IN (${claimScope}) AND t.closed_at IS NULL;`,
    ...[
      ['vendor_a_id', 'vendor_b_id'],
      ['vendor_b_id', 'vendor_a_id'],
    ].map(
      ([recipient, other]) =>
        `INSERT INTO audit_log (id, actor_id, actor_type, action, entity_type, entity_id, metadata, created_at, vendor_id) ` +
        `SELECT ${SQL_UUID}, NULL, 'system', 'notification.sent', 'claim_thread', t.id, ` +
        `jsonb_build_object('kind', 'thread_closed'::text, 'notificationId', 'portal-thread-closed'::text, ` +
        `'vendorId', t.${recipient}, 'otherVendorId', t.${other}, 'otherVendorName', ov.company_name, ` +
        `'threadId', t.id, 'claimId', t.claim_id, 'closedReason', 'claim_removed'::text, ` +
        `'dataObject', CASE WHEN d.id IS NULL THEN NULL ELSE jsonb_build_object('slug', d.slug, 'name', d.name) END), ` +
        `${sqlText(now)}, t.${recipient} ` +
        `FROM claim_threads t LEFT JOIN vendors ov ON ov.id = t.${other} ` +
        `LEFT JOIN claims c ON c.id = t.claim_id ` +
        `LEFT JOIN taxonomy_data_objects d ON d.id = c.data_object_id ` +
        `WHERE t.claim_id IN (${claimScope}) AND t.closed_at IS NULL;`,
    ),
    `UPDATE claim_threads SET claim_id = NULL, ` +
      `anchor_snapshot = coalesce(anchor_snapshot, (SELECT jsonb_build_object('anchorId', c.anchor_id, 'dataObjectId', c.data_object_id) FROM claims c WHERE c.id = claim_threads.claim_id)), ` +
      `closed_at = coalesce(closed_at, ${sqlText(now)}), ` +
      `closed_reason = coalesce(closed_reason, 'claim_removed') ` +
      `WHERE claim_id IN (${claimScope});`,
  ];
}

/**
 * The child-to-parent DELETEs for a set of anchor rows, every one scoped to the rows
 * that are still NOT vendor-held at write time (AECI-1005 review for `integrations`,
 * AECI-1088 for `connector_evidenced_pairs`). A row claimed after the plan keeps
 * itself, its claims and their attestations, and the verify step reports it.
 *
 * `table` is the anchor table, `anchorColumn` the `claims` column that points at it,
 * `ph` the quoted id list and `keep` the {@link notVendorHeldSql} suffix for that
 * table's own DDL. Explicit child-to-parent, so the run deletes the same rows whatever
 * each foreign key's `ON DELETE` action is (D1 did not always enforce keys at all).
 *
 * `threadDetach` (`{ now, metadata }`, AECI-1542) puts {@link claimThreadDetachSql}
 * first, scoped to the same claims. Pass it on every tier that has `claim_threads`.
 */
export function guardedAnchorDeleteSql({ table, anchorColumn, ph, keep, threadDetach }) {
  const deletable = `SELECT id FROM ${table} WHERE id IN (${ph})${keep}`;
  return [
    ...(threadDetach
      ? claimThreadDetachSql({
          claimScope: `SELECT id FROM claims WHERE ${anchorColumn} IN (${deletable})`,
          ...threadDetach,
        })
      : []),
    `DELETE FROM attestations WHERE claim_id IN (SELECT id FROM claims WHERE ${anchorColumn} IN (${deletable}));`,
    `DELETE FROM claims WHERE ${anchorColumn} IN (${deletable});`,
    `DELETE FROM ${table} WHERE id IN (${ph})${keep};`,
  ];
}

/** The rule. Accepts either spelling of the columns, so a raw `SELECT *` row and an
 *  aliased one both work. */
export function isVendorHeld(row) {
  if (!row) return false;
  const claimedAt = row.claimedAt ?? row.claimed_at ?? null;
  return (claimedAt !== null && claimedAt !== undefined) || row.origin === 'vendor';
}

/**
 * The retraction consumer's refusal set: every resolved live row that is
 * vendor-held and NOT on the operator's HOLD list.
 *
 * A held vendor-held row is fine. HOLD never deletes and never confirms, which is
 * exactly what a vendor-owned row needs: its journal entry stays pending until
 * someone rules on it. Anything else vendor-held is a delete the lane must refuse.
 *
 * `items` are `{ entry: { supabaseId }, table, row }`, as the consumer builds them.
 */
export function vendorHeldRefusals(items, hold = {}) {
  return items.filter((item) => isVendorHeld(item.row) && !hold[item.entry.supabaseId]);
}
