/**
 * The public read of AECi's corrections (AECI-1614). One statement per entity table,
 * meant for the page's existing `db.batch`. It adds no round trip and no query per row:
 * each scope is a predicate on the page's slug-keyed ids, so no id list is bound and D1's
 * 100-parameter cap is out of reach. It reads lifted rows too (ADR 0039).
 *
 * The live value comes back from the same statement as a `CASE` over the entity's own
 * columns, so a row list need not select a description per row to compare one correction.
 * The selection is the guard: `reason`, `internal_note`, `lift_reason`, `set_by` and
 * `vendor_id` are never read here, so no mapper can publish them.
 */

import type { FieldOverrideEntityType } from '@aeci/shared';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import {
  connectorEvidencedPairs,
  fieldOverrides,
  integrations,
  products,
  vendors,
} from '../db/schema';

import type { CorrectionRow } from './field-captions';
import { PRODUCT_OVERRIDE_COLUMNS, VENDOR_OVERRIDE_COLUMNS } from './field-overrides';
import { CONTEST_FIELD_COLUMNS, EDIT_FIELD_COLUMNS } from './integration-contests';

/**
 * The columns a correction can caption, per entity (AECI-1628). READ-ONLY and kept apart
 * from the lock maps on purpose: a field here is captioned, not lockable. `logo_url` is
 * recorded by the admin logo overwrite, and the integration fields add the two contest
 * fields an owner cannot edit (`website`, `mechanism_url`), recorded by a contest accept.
 * A field missing from its map reads `live = NULL`, so its correction shows only as a
 * removal.
 */
export const CAPTION_COLUMNS = {
  vendor: { ...VENDOR_OVERRIDE_COLUMNS, logo_url: 'logoUrl' },
  product: { ...PRODUCT_OVERRIDE_COLUMNS, logo_url: 'logoUrl' },
  integration: { ...CONTEST_FIELD_COLUMNS, ...EDIT_FIELD_COLUMNS },
} as const satisfies Record<'vendor' | 'product' | 'integration', Readonly<Record<string, string>>>;

/** `CASE field WHEN 'website' THEN to_jsonb("website") ... END`. A field with no column
 *  (a facet) reads NULL, and the mapper compares it against the product's slugs instead.
 *  Postgres needs one type across the arms, and the columns mix text and integer, so each
 *  arm is jsonb and the read parses it back to the column's own JS type. */
function liveValue(table: PgTable, columns: Readonly<Record<string, string>>): SQL {
  const byKey = table as unknown as Record<string, PgColumn>;
  const arms = Object.entries(columns).map(
    ([field, key]) => sql`WHEN ${field} THEN to_jsonb(${byKey[key]})`,
  );
  return sql`CASE ${fieldOverrides.field} ${sql.join(arms, sql` `)} END`;
}

/** The jsonb text of a live value, back to its JS value. SQL NULL and JSON null both read null. */
function parseLive(raw: unknown): CorrectionRow['live'] {
  if (raw === null || raw === undefined) return null;
  return JSON.parse(String(raw)) as CorrectionRow['live'];
}

function correctionsQuery(
  db: Db,
  entityType: FieldOverrideEntityType,
  table: PgTable,
  id: PgColumn,
  columns: Readonly<Record<string, string>>,
  scope: SQL | undefined,
) {
  return db
    .select({
      id: fieldOverrides.id,
      entityId: fieldOverrides.entityId,
      field: fieldOverrides.field,
      value: fieldOverrides.value,
      sourceUrl: fieldOverrides.sourceUrl,
      setAt: fieldOverrides.setAt,
      live: sql<CorrectionRow['live']>`(${liveValue(table, columns)})::text`.mapWith(parseLive),
    })
    .from(fieldOverrides)
    .innerJoin(table, eq(id, fieldOverrides.entityId))
    .where(and(eq(fieldOverrides.entityType, entityType), scope));
}

/** Corrections on the vendors `scope` selects. */
export function vendorCorrectionsQuery(db: Db, scope: SQL | undefined) {
  return correctionsQuery(db, 'vendor', vendors, vendors.id, CAPTION_COLUMNS.vendor, scope);
}

/** Corrections on the products `scope` selects. */
export function productCorrectionsQuery(db: Db, scope: SQL | undefined) {
  return correctionsQuery(db, 'product', products, products.id, CAPTION_COLUMNS.product, scope);
}

/** Corrections on the `integrations` rows `scope` selects. */
export function integrationCorrectionsQuery(db: Db, scope: SQL | undefined) {
  return correctionsQuery(
    db,
    'integration',
    integrations,
    integrations.id,
    CAPTION_COLUMNS.integration,
    scope,
  );
}

/** Corrections on the `connector_evidenced_pairs` rows `scope` selects. A pair has no
 *  `mechanism_kind` column, and that field is never offered on one. */
export function evidencedPairCorrectionsQuery(db: Db, scope: SQL | undefined) {
  const { mechanism_kind: _frozen, ...columns } = CAPTION_COLUMNS.integration;
  return correctionsQuery(
    db,
    'connector_evidenced_pair',
    connectorEvidencedPairs,
    connectorEvidencedPairs.id,
    columns,
    scope,
  );
}

/** Rows from any of the reads above, keyed by entity id. Ids are UUIDs across all four
 *  tables, so one map serves a page. */
export function groupCorrections(
  ...reads: ReadonlyArray<readonly CorrectionRow[]>
): Map<string, CorrectionRow[]> {
  const out = new Map<string, CorrectionRow[]>();
  for (const rows of reads) {
    for (const row of rows) {
      const list = out.get(row.entityId);
      if (list) list.push(row);
      else out.set(row.entityId, [row]);
    }
  }
  return out;
}
