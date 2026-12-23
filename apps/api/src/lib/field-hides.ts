/**
 * The single-value hide, "under review" (AECI-1238 section B, ADR 0052 amendment,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). The ONE place its read and clear rules live.
 *
 * A `field_hides` row with `cleared_at` NULL hides one field on one record, held by a
 * vendor or by AECi (AECI-2315): the public read masks the value to `null` and lists the
 * field in `under_review`. Three writes end it, each in its own write's batch:
 *
 *   1. an admin restore (`POST /api/admin/field-hides/:id/restore`, `clear_kind
 *      'restored'`);
 *   2. an AECi correction of the field (`POST /api/admin/field-overrides`, `clear_kind
 *      'corrected'`), through `correctionHideClear` in `routes/admin-field-overrides.ts`,
 *      and the AECi contest accept on a claimed row (`routes/admin-contests.ts`), through
 *      {@link vendorEditHideClears} with `kind: 'corrected'`;
 *   3. the vendor's own edit that CHANGES the field (`clear_kind 'vendor_edit'`), through
 *      {@link vendorEditHideClears}. Every vendor writer of a hideable field calls it:
 *      the writers named in the header of `lib/field-overrides.ts`, which are the same
 *      writers the lock guards.
 *
 * A fourth thing ends it with no write (AECI-2315): **a new value**. The hide row stores
 * `hidden_value`, the `json_quote()` of the live value when it was set. Every reader
 * masks only while the live value still equals it ({@link hideMasksSql}). On an AECi-held
 * record promote writes the value, so a promote of the corrected value ends the hide on
 * every reader, and promote never touches this table. A row with `hidden_value` NULL
 * (set before AECI-2315) masks until it is cleared.
 *
 * **Both integration tables are one id space.** A cross-table move keeps the row's id
 * and moves it between `integrations` and `connector_evidenced_pairs`, while the hide
 * keeps its `entity_type`. So every read and clear of an integration-like hide matches
 * either type ({@link hideEntityTypesFor}). The two tables name every hideable column
 * alike.
 *
 * A clear is a guarded `UPDATE … WHERE cleared_at IS NULL`. Its audit row is an
 * `INSERT … SELECT` on the same guard, placed BEFORE the UPDATE, so a hide another write
 * cleared a moment earlier gets no second row and the batch still commits.
 *
 * The public read is one statement per entity table, for the page's existing batch, as
 * `lib/field-corrections.ts` does. It selects the entity id and the field name, nothing
 * else: the reason, note and source can never reach a public mapper.
 */

import type { FieldHideEntityType, HiddenField } from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { and, desc, eq, inArray, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import { connectorEvidencedPairs, fieldHides, integrations, products, vendors } from '../db/schema';

import { auditInsertWhere, type BatchStmt } from './audit';
import { NO_VENDOR_STAMP, type VendorAuditStamp } from './audit-vendor';
import { chunked } from './promote-claims';

/** The audit action prefix: `integration.*` covers both anchor tables. */
export function fieldHideActionPrefix(
  entityType: FieldHideEntityType,
): 'vendor' | 'product' | 'integration' {
  return entityType === 'connector_evidenced_pair' ? 'integration' : entityType;
}

// ─── The value snapshot (AECI-2315) ──────────────────────────────────────────

/** The entity types a hide on `entityType` may be stored under: both integration
 *  tables for an integration-like record (a cross-table move keeps the id). */
export function hideEntityTypesFor(entityType: FieldHideEntityType): FieldHideEntityType[] {
  return entityType === 'vendor' || entityType === 'product'
    ? [entityType]
    : ['integration', 'connector_evidenced_pair'];
}

/**
 * The column each hideable field reads, per table. `field-hides.spec.ts` asserts it
 * covers `fieldHideFieldsFor` for every entity type, so a new hideable field cannot be
 * added without its column.
 */
export const HIDE_COLUMNS = {
  vendor: {
    website: vendors.website,
    headquarters: vendors.headquarters,
    founded_year: vendors.foundedYear,
    ownership_type: vendors.ownershipType,
    parent_company: vendors.parentCompany,
    company_size: vendors.companySize,
    funding_stage: vendors.fundingStage,
    contact_email: vendors.contactEmail,
    phone_number: vendors.phoneNumber,
    linkedin_url: vendors.linkedinUrl,
    x_url: vendors.xUrl,
    facebook_url: vendors.facebookUrl,
    instagram_url: vendors.instagramUrl,
    youtube_url: vendors.youtubeUrl,
    wiki_url: vendors.wikiUrl,
    github_org: vendors.githubOrg,
    description: vendors.description,
  },
  product: {
    website: products.website,
    tool_integrations_url: products.toolIntegrationsUrl,
    api_docs_url: products.apiDocsUrl,
    description: products.description,
    summary: products.summary,
  },
  integration: {
    mechanism_name: integrations.mechanismName,
    description: integrations.description,
    listing_url: integrations.listingUrl,
    docs_url: integrations.docsUrl,
    pricing_model: integrations.pricingModel,
    maturity: integrations.maturity,
    pricing_url: integrations.pricingUrl,
  },
  connector_evidenced_pair: {
    mechanism_name: connectorEvidencedPairs.mechanismName,
    description: connectorEvidencedPairs.description,
    listing_url: connectorEvidencedPairs.listingUrl,
    docs_url: connectorEvidencedPairs.docsUrl,
    pricing_model: connectorEvidencedPairs.pricingModel,
    maturity: connectorEvidencedPairs.maturity,
    pricing_url: connectorEvidencedPairs.pricingUrl,
  },
} as const satisfies Record<FieldHideEntityType, Record<string, PgColumn>>;

const HIDE_TABLE_NAMES: Record<FieldHideEntityType, string> = {
  vendor: 'vendors',
  product: 'products',
  integration: 'integrations',
  connector_evidenced_pair: 'connector_evidenced_pairs',
};

/** `json_quote()` of one table's column for `field`, read by id. NULL when no row. */
function liveJsonIn(entityType: FieldHideEntityType, field: SQLWrapper, id: SQLWrapper): SQL {
  const t = sql.raw(`"${HIDE_TABLE_NAMES[entityType]}"`);
  // The field names are SQL literals, not parameters: they are `HIDE_COLUMNS`' own
  // constant keys (`[a-z_]` only), and binding them would add 37 parameters to every read
  // that masks, past D1's 100-parameter cap on a chunked id list (AECI-2315 review).
  const arms = Object.entries(HIDE_COLUMNS[entityType] as Record<string, PgColumn>).map(
    ([name, column]) =>
      // Each arm is JSON, so arms over text, integer and boolean columns share one type.
      // A NULL column reads as JSON `null`, as SQLite's `json_quote(NULL)` did.
      sql.raw(
        `WHEN '${name}' THEN coalesce(to_jsonb("${HIDE_TABLE_NAMES[entityType]}"."${column.name}"), 'null'::jsonb)`,
      ),
  );
  return sql`(SELECT (CASE ${field} ${sql.join(arms, sql` `)} END)::text FROM ${t} WHERE ${t}."id" = ${id})`;
}

/**
 * The live value of `field` on the record, as JSON text. An integration-like
 * record is read from whichever table holds its id now. One expression writes the
 * snapshot and every reader compares against it, so the two agree byte for byte.
 */
function liveJson(entityType: SQLWrapper, field: SQLWrapper, id: SQLWrapper): SQL {
  return sql`CASE ${entityType}
    WHEN 'vendor' THEN ${liveJsonIn('vendor', field, id)}
    WHEN 'product' THEN ${liveJsonIn('product', field, id)}
    ELSE coalesce(${liveJsonIn('integration', field, id)}, ${liveJsonIn('connector_evidenced_pair', field, id)})
  END`;
}

/**
 * The snapshot to store as `field_hides.hidden_value` on a new hide. It is read when the
 * batch runs, not when the admin opened the form: a promote that lands in between is the
 * value captured, and the hide then masks that value. It still keeps the disputed value
 * off the page, and the window is the length of one request.
 */
export function hiddenValueSnapshotSql(
  entityType: FieldHideEntityType,
  entityId: string,
  field: string,
): SQL {
  return sql`(${liveJson(sql`${entityType}`, sql`${field}`, sql`${entityId}`)})`;
}

/**
 * The hide on the `field_hides` row in scope still masks: its live value equals its
 * snapshot, or it has no snapshot. Pair with `cleared_at IS NULL`. `alias` names the
 * `field_hides` reference in the enclosing query.
 */
export function hideMasksSql(alias?: string): SQL {
  // Without an alias the columns are Drizzle's own, so a relational query re-aliases them.
  const columns: Record<string, SQLWrapper> = alias
    ? Object.fromEntries(
        ['hidden_value', 'entity_type', 'field', 'entity_id'].map((name) => [
          name,
          sql.raw(`"${alias}"."${name}"`),
        ]),
      )
    : {
        hidden_value: fieldHides.hiddenValue,
        entity_type: fieldHides.entityType,
        field: fieldHides.field,
        entity_id: fieldHides.entityId,
      };
  return sql`(${columns.hidden_value} IS NULL OR ${columns.hidden_value} IS NOT DISTINCT FROM ${liveJson(
    columns.entity_type!,
    columns.field!,
    columns.entity_id!,
  )})`;
}

/** An active hide that still masks: the predicate every reader of a hide uses. */
export function maskingHideWhere(): SQL {
  return and(isNull(fieldHides.clearedAt), hideMasksSql())!;
}

// ─── Vendor reads ────────────────────────────────────────────────────────────

/**
 * Active hides for many entities of one type, keyed by entity id, newest first: the
 * portal's `hidden_fields`. Chunked for D1's 100-parameter cap, as
 * `lockedFieldsByEntity`. Never the internal note.
 *
 * `viewerVendorId` is the vendor reading (§11d.7). The reason and the source go only to
 * the hide's `vendor_id`, the holder AECi told. Any other viewer gets the field and
 * `set_at` with `reason` and `source_url` null. A hide with no `vendor_id` shows its
 * reason to no vendor.
 */
export async function hiddenFieldsByEntity(
  db: Db,
  entityType: FieldHideEntityType,
  entityIds: readonly string[],
  viewerVendorId: string,
): Promise<Map<string, HiddenField[]>> {
  const out = new Map<string, HiddenField[]>();
  const ids = [...new Set(entityIds)];
  if (ids.length === 0) return out;
  const rows = (
    await Promise.all(
      chunked(ids).map((slice) =>
        db
          .select({
            entityId: fieldHides.entityId,
            field: fieldHides.field,
            reason: fieldHides.reason,
            setAt: fieldHides.setAt,
            sourceUrl: fieldHides.sourceUrl,
            vendorId: fieldHides.vendorId,
          })
          .from(fieldHides)
          .where(
            and(
              inArray(fieldHides.entityType, hideEntityTypesFor(entityType)),
              inArray(fieldHides.entityId, slice),
              maskingHideWhere(),
            ),
          )
          .orderBy(desc(fieldHides.setAt)),
      ),
    )
  ).flat();
  for (const row of rows) {
    const list = out.get(row.entityId) ?? [];
    const holder = row.vendorId !== null && row.vendorId === viewerVendorId;
    list.push({
      field: row.field,
      reason: holder ? row.reason : null,
      set_at: row.setAt,
      source_url: holder ? row.sourceUrl : null,
    });
    out.set(row.entityId, list);
  }
  return out;
}

/** Every active hide on one entity, as `viewerVendorId` sees it. */
export async function activeHidesOn(
  db: Db,
  entityType: FieldHideEntityType,
  entityId: string,
  viewerVendorId: string,
): Promise<HiddenField[]> {
  return (
    (await hiddenFieldsByEntity(db, entityType, [entityId], viewerVendorId)).get(entityId) ?? []
  );
}

// ─── Clears ──────────────────────────────────────────────────────────────────

/** One active hide, as a clear needs it. */
export interface ActiveHideRow {
  id: string;
  field: string;
  vendorId: string | null;
}

/** The active hides among `fields` on one entity. Empty for an empty field list. */
export async function activeHidesAmong(
  db: Db,
  entityType: FieldHideEntityType,
  entityId: string,
  fields: readonly string[],
): Promise<ActiveHideRow[]> {
  if (fields.length === 0) return [];
  return db
    .select({ id: fieldHides.id, field: fieldHides.field, vendorId: fieldHides.vendorId })
    .from(fieldHides)
    .where(
      and(
        inArray(fieldHides.entityType, hideEntityTypesFor(entityType)),
        eq(fieldHides.entityId, entityId),
        isNull(fieldHides.clearedAt),
        inArray(fieldHides.field, [...fields]),
      ),
    );
}

/** The guard every clear shares: this hide, still active. */
function stillActive(hideId: string): SQL {
  return and(eq(fieldHides.id, hideId), isNull(fieldHides.clearedAt))!;
}

/**
 * The statements that clear one hide: the guarded audit row, then the guarded UPDATE.
 * The audit row lands only while the hide is still active, so it must come first.
 */
export function hideClearStatements(
  db: Db,
  hideId: string,
  audit: AuditLogEntry,
  clear: {
    actorId: string | null;
    at: string;
    kind: 'restored' | 'corrected' | 'vendor_edit';
    reason: string | null;
  },
): BatchStmt[] {
  return [
    auditInsertWhere(db, audit, { from: fieldHides, where: stillActive(hideId) }),
    db
      .update(fieldHides)
      .set({
        clearedAt: clear.at,
        clearedBy: clear.actorId,
        clearKind: clear.kind,
        clearReason: clear.reason,
      })
      .where(stillActive(hideId)),
  ];
}

/**
 * A row (a `notification.sent`) that lands only while the hide is still active. Put it
 * BEFORE that hide's {@link hideClearStatements}, which clear the hide, so a hide
 * another write already cleared tells nobody a second time.
 */
export function guardedHideAuditStatement(db: Db, hideId: string, entry: AuditLogEntry): BatchStmt {
  return auditInsertWhere(db, entry, { from: fieldHides, where: stillActive(hideId) });
}

/**
 * Writer 3: the vendor's own edit ended a hide. Call it with the wire fields the write
 * actually CHANGES (a resend of the stored value changes nothing and ends nothing). One
 * handler read, then for each active hide among them the guarded audit row and UPDATE,
 * for the writer's own batch. The `<entity>.field_hide_cleared` row carries `clearKind:
 * 'vendor_edit'` and the writer's vendor stamp. No notice: the vendor made the change.
 *
 * After commit, forward `landedAuditEntries(db, audits)`, not `audits`: a hide an admin
 * cleared in the same instant wrote no row here.
 *
 * A hide set between this read and the batch survives on the new value. The admin set
 * it after the vendor began the save, so AECi still holds it, and the admin list shows it.
 */
export async function vendorEditHideClears(
  db: Db,
  input: {
    entityType: FieldHideEntityType;
    entityId: string;
    changedFields: readonly string[];
    actor: { actorId: string | null; actorType: AuditLogEntry['actorType'] };
    /** The vendor and plan columns of the audit row. A vendor writer passes
     *  `stampEntry` instead, so the row carries the session's stamp. */
    stamp?: VendorAuditStamp;
    /** Applied to each audit entry before its statement is built (a vendor writer's
     *  `vendorAuditEntry`), because the `INSERT … SELECT` binds the values at once. */
    stampEntry?: (entry: AuditLogEntry) => AuditLogEntry;
    at: string;
    /** `metadata.source` the writer stamps on its own audit rows. */
    source: string;
    /** `vendor_edit` (default) for the vendor's own write. `corrected` for an AECi write
     *  that replaced the value in a vendor writer's path: the AECi contest accept. */
    kind?: 'vendor_edit' | 'corrected';
    /** `clear_reason` on a `corrected` clear: the vendor-visible reason. */
    reason?: string | null;
  },
): Promise<{ stmts: BatchStmt[]; audits: AuditLogEntry[]; hides: ActiveHideRow[] }> {
  const hides = await activeHidesAmong(db, input.entityType, input.entityId, input.changedFields);
  const kind = input.kind ?? 'vendor_edit';
  // A writer with `stampEntry` stamps each entry itself; `NO_VENDOR_STAMP` is the base.
  const stamp: VendorAuditStamp = input.stamp ?? NO_VENDOR_STAMP;
  const stmts: BatchStmt[] = [];
  const audits: AuditLogEntry[] = [];
  for (const hide of hides) {
    let audit: AuditLogEntry = {
      ...input.actor,
      action: `${fieldHideActionPrefix(input.entityType)}.field_hide_cleared`,
      entityType: input.entityType,
      entityId: input.entityId,
      ...stamp,
      ...(input.entityType === 'product' ? { productId: input.entityId } : {}),
      beforeState: { cleared_at: null },
      afterState: { cleared_at: input.at, clear_kind: kind },
      metadata: {
        source: input.source,
        field: hide.field,
        fieldHideId: hide.id,
        clearKind: kind,
      },
    };
    if (input.stampEntry) audit = input.stampEntry(audit);
    audits.push(audit);
    stmts.push(
      ...hideClearStatements(db, hide.id, audit, {
        actorId: input.actor.actorId,
        at: input.at,
        kind,
        reason: kind === 'corrected' ? (input.reason ?? null) : null,
      }),
    );
  }
  return { stmts, audits, hides };
}

/**
 * The wire fields among `fields` whose value differs between `before` and `after`, both
 * keyed by column through `columns` (wire field → row key). A field with no column is
 * skipped. `undefined` and `null` agree, so a resend of the stored value changes nothing.
 */
export function changedHideableFields(
  fields: readonly string[],
  columns: Readonly<Record<string, string>>,
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): string[] {
  return fields.filter((field) => {
    const column = columns[field];
    if (column === undefined || !(column in after)) return false;
    return (before[column] ?? null) !== (after[column] ?? null);
  });
}

// ─── Public reads ────────────────────────────────────────────────────────────

/** One active hide as the public read selects it: the field name, nothing else. */
export interface PublicHideRow {
  entityId: string;
  field: string;
}

function hidesQuery(
  db: Db,
  entityType: FieldHideEntityType,
  table: PgTable,
  id: PgColumn,
  scope: SQL | undefined,
) {
  return db
    .select({ entityId: fieldHides.entityId, field: fieldHides.field })
    .from(fieldHides)
    .innerJoin(table, eq(id, fieldHides.entityId))
    .where(
      and(
        inArray(fieldHides.entityType, hideEntityTypesFor(entityType)),
        maskingHideWhere(),
        scope,
      ),
    );
}

/** Active hides on the vendors `scope` selects. */
export function vendorHidesQuery(db: Db, scope: SQL | undefined) {
  return hidesQuery(db, 'vendor', vendors, vendors.id, scope);
}

/** Active hides on the products `scope` selects. */
export function productHidesQuery(db: Db, scope: SQL | undefined) {
  return hidesQuery(db, 'product', products, products.id, scope);
}

/** Active hides on the `integrations` rows `scope` selects. */
export function integrationHidesQuery(db: Db, scope: SQL | undefined) {
  return hidesQuery(db, 'integration', integrations, integrations.id, scope);
}

/** Active hides on the `connector_evidenced_pairs` rows `scope` selects. */
export function evidencedPairHidesQuery(db: Db, scope: SQL | undefined) {
  return hidesQuery(
    db,
    'connector_evidenced_pair',
    connectorEvidencedPairs,
    connectorEvidencedPairs.id,
    scope,
  );
}

/** Rows from any of the reads above, keyed by entity id, each list sorted. Ids are
 *  UUIDs across all four tables, so one map serves a page. */
export function groupHides(
  ...reads: ReadonlyArray<readonly PublicHideRow[]>
): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const rows of reads) {
    for (const row of rows) {
      const set = out.get(row.entityId) ?? new Set<string>();
      set.add(row.field);
      out.set(row.entityId, set);
    }
  }
  return new Map(
    [...out].map(([id, set]) => [id, [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))]),
  );
}

/** The hidden fields of one entity, sorted. `[]` when none (or no map was passed). */
export function hiddenOf(hides: ReadonlyMap<string, readonly string[]> | undefined, id: string) {
  return hides?.get(id) ?? [];
}

/**
 * `payload` with every field in `hidden` set to `null`, where the payload carries it
 * under the same key. The public shapes use the wire names (`website`, `docs_url`,
 * `description`), so the key IS the field. `rename` maps a field the payload carries
 * under another key.
 */
export function maskHiddenFields<T extends object>(
  payload: T,
  hidden: readonly string[],
  rename: Readonly<Record<string, string>> = {},
): T {
  if (hidden.length === 0) return payload;
  const next: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const field of hidden) {
    const key = rename[field] ?? field;
    if (key in next) next[key] = null;
  }
  return next as T;
}

/** A raw `sql` predicate: the entity has no active hide on `field`. For SQL-side masks
 *  (search transforms that select a column directly). */
export function noActiveHideSql(
  entityType: FieldHideEntityType,
  entityId: PgColumn | SQL,
  field: string,
): SQL {
  const types = sql.join(
    hideEntityTypesFor(entityType).map((type) => sql`${type}`),
    sql`, `,
  );
  return sql`NOT EXISTS (SELECT 1 FROM "field_hides" fh WHERE fh."entity_type" IN (${types})
    AND fh."entity_id" = ${entityId} AND fh."field" = ${field} AND fh."cleared_at" IS NULL
    AND ${hideMasksSql('fh')})`;
}
