/**
 * AECI-2612: the retract CLIs take their table, column and foreign-key facts from the
 * Drizzle schema (`db/schema-introspection.ts`), not from the live catalog. This spec
 * proves the two sources agree on the migrated and seeded harness database.
 *
 *   1. The schema's foreign-key list equals the database's, key for key, with the same
 *      `ON DELETE` action. The database side reads `pg_constraint` (ADR 0065).
 *   2. Every plan flag the schema now sets equals what the probes and DDL parses the
 *      CLIs ran up to fb0ccf358 report on the same database. Those probes survive in
 *      `retract-product.ts` as this spec's oracle. Postgres keeps no `CREATE TABLE`
 *      text, so the DDL parses read one built from `information_schema.columns`.
 *   3. `PRODUCT_FK_HANDLING` and `VENDOR_FK_HANDLING` cover exactly the schema's
 *      foreign keys into `products` and `vendors`.
 *   4. The preflight reads pass on the migrated database and fail on one behind it.
 *
 * The database side reads `information_schema` and `pg_catalog`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  foreignKeysInto,
  schemaColumns,
  schemaForeignKeys,
  schemaTables,
} from '../db/schema-introspection';
import { makeTestDb, type TestDb } from '../test/d1';
import { columnExistsQuery } from '../db/dialect';
import {
  buildSchemaPreflightStatements,
  ddlHasAuditVendorColumns,
  ddlHasPageViewPairColumns,
  ddlHasVendorHeldColumns,
  LICENSES_TABLE_SQL,
  PRODUCT_DATA_OBJECTS_TABLE_SQL,
  PRODUCT_FK_HANDLING,
  RETRACT_PRODUCT_SCHEMA,
  retractSchemaOptions,
  REVIEW_RESPONSES_TABLE_SQL,
  VENDOR_LINKS_TABLE_SQL,
} from './retract-product';
import {
  RETRACT_VENDOR_SCHEMA,
  retractVendorSchemaOptions,
  VENDOR_FK_HANDLING,
} from './retract-vendor';

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

let t: TestDb;
beforeAll(async () => {
  t = await makeTestDb();
  // Seeded, so the probes read a database in use, not an empty one.
  await t.run(
    `INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('p1', 'p1', 'P1', 'promoted', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  await t.run(
    `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v1', 'v1', 'V1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  await t.run(
    `INSERT INTO product_vendors (product_id, vendor_id, created_at) VALUES ('p1', 'v1', '2026-01-01T00:00:00.000Z')`,
  );
});
afterAll(() => t.dispose());

/** The base tables of the app schema. */
async function dbTables(db: TestDb): Promise<string[]> {
  const rows = (await db.all(
    `SELECT table_name AS "name" FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
  )) as Array<{ name: string }>;
  return rows.map((r) => r.name).sort(byText);
}

async function dbHasTable(db: TestDb, table: string): Promise<boolean> {
  return (await dbTables(db)).includes(table);
}

/** Every column, generated ones included. */
async function dbColumns(db: TestDb, table: string): Promise<string[]> {
  const rows = (await db.all(
    `SELECT column_name AS "name" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?`,
    table,
  )) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

/** `pg_constraint.confdeltype` as DDL spells the action. */
const ON_DELETE: Record<string, string> = {
  a: 'no action',
  r: 'restrict',
  c: 'cascade',
  n: 'set null',
  d: 'set default',
};

async function ddlOf(db: TestDb, probe: string): Promise<string | undefined> {
  return ((await db.get(probe)) as { sql: string } | undefined)?.sql;
}

describe('the schema matches the migrated database', () => {
  // The table list itself is `schema-tables.spec.ts` (AECI-2614).
  it('declares the same columns on every table', async () => {
    for (const table of schemaTables().keys()) {
      expect([...schemaColumns(table)].sort(byText), table).toEqual(
        (await dbColumns(t, table)).sort(byText),
      );
    }
  });

  it('declares the same foreign keys, with the same ON DELETE action', async () => {
    // One row per column pair of every foreign key in the app schema.
    const rows = (await t.all(
      `SELECT src.relname AS "from_table", sa.attname AS "from_col", dst.relname AS "to_table", da.attname AS "to_col", c.confdeltype AS "on_delete"
       FROM pg_constraint c
       JOIN pg_class src ON src.oid = c.conrelid
       JOIN pg_class dst ON dst.oid = c.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(src_att, dst_att)
       JOIN pg_attribute sa ON sa.attrelid = c.conrelid AND sa.attnum = k.src_att
       JOIN pg_attribute da ON da.attrelid = c.confrelid AND da.attnum = k.dst_att
       WHERE c.contype = 'f' AND n.nspname = current_schema()`,
    )) as Array<{
      from_table: string;
      from_col: string;
      to_table: string;
      to_col: string;
      on_delete: string;
    }>;
    const fromDb = rows.map(
      (r) => `${r.from_table}.${r.from_col} -> ${r.to_table}.${r.to_col} ${ON_DELETE[r.on_delete]}`,
    );
    const fromSchema = schemaForeignKeys().map(
      (fk) => `${fk.tableFrom}.${fk.columnFrom} -> ${fk.tableTo}.${fk.columnTo} ${fk.onDelete}`,
    );
    expect(fromSchema.length).toBeGreaterThan(100);
    expect(fromSchema.sort(byText)).toEqual(fromDb.sort(byText));
  });
});

describe('every plan flag equals what the fb0ccf358 probe or DDL parse reported', () => {
  it('retract-product', async () => {
    const fromSchema = retractSchemaOptions();
    const fromProbes: typeof fromSchema = {
      vendorHeldColumns: ddlHasVendorHeldColumns(await ddlOf(t, 'integrations')),
      vendorHeldPairColumns: ddlHasVendorHeldColumns(await ddlOf(t, 'connector_evidenced_pairs')),
      vendorLinksTable: Boolean(await t.get(VENDOR_LINKS_TABLE_SQL)),
      reviewResponsesTable: Boolean(await t.get(REVIEW_RESPONSES_TABLE_SQL)),
      reviewUpdatesTable: await dbHasTable(t, 'review_updates'),
      productDataObjectsTable: Boolean(await t.get(PRODUCT_DATA_OBJECTS_TABLE_SQL)),
      pageViewPairColumns: ddlHasPageViewPairColumns(await ddlOf(t, PAGE_VIEWS_DDL_SQL)),
      auditVendorColumns: ddlHasAuditVendorColumns(await ddlOf(t, AUDIT_LOG_DDL_SQL)),
      // fb0ccf358's `ddlHasEvidencedContestAnchor`: the contest table has the column.
      evidencedContestAnchor: Boolean(
        await t.get(columnExistsQuery('integration_field_challenges', 'evidenced_pair_id')),
      ),
      licensesTable: Boolean(await t.get(LICENSES_TABLE_SQL)),
      claimThreadsTable: await dbHasTable(t, 'claim_threads'),
      claimOwnerAnswersTable: await dbHasTable(t, 'claim_owner_answers'),
      claimAeciCorrectionsTable: await dbHasTable(t, 'claim_aeci_corrections'),
      // fb0ccf358's `TAXONOMY_STORED_COUNTS_SQL`.
      taxonomyStoredCounts: Boolean(
        await t.get(columnExistsQuery('taxonomy_categories', 'product_count')),
      ),
    };
    expect(fromSchema).toEqual(fromProbes);
    // At HEAD every flag is on, so the widest plan runs.
    expect(Object.values(fromSchema).every(Boolean)).toBe(true);
  });

  it('retract-vendor', async () => {
    const fromSchema = retractVendorSchemaOptions();
    const fromProbes: typeof fromSchema = {
      reviewResponsesTable: Boolean(await t.get(REVIEW_RESPONSES_TABLE_SQL)),
      billingAccountsTable: await dbHasTable(t, 'billing_accounts'),
      productProposalsTable: await dbHasTable(t, 'product_proposals'),
      claimThreadsTable: await dbHasTable(t, 'claim_threads'),
      vendorSuspensionsTable: await dbHasTable(t, 'vendor_suspensions'),
      claimOwnerAnswersTable: await dbHasTable(t, 'claim_owner_answers'),
      auditVendorColumns: ddlHasAuditVendorColumns(await ddlOf(t, 'audit_log')),
    };
    expect(fromSchema).toEqual(fromProbes);
    expect(Object.values(fromSchema).every(Boolean)).toBe(true);
  });
});

describe('the FK handling maps cover exactly the schema foreign keys', () => {
  it('PRODUCT_FK_HANDLING: every FK into products', () => {
    expect(Object.keys(PRODUCT_FK_HANDLING).sort(byText)).toEqual(foreignKeysInto(['products']));
  });

  it('VENDOR_FK_HANDLING: every FK into vendors', () => {
    expect(Object.keys(VENDOR_FK_HANDLING).sort(byText)).toEqual(foreignKeysInto(['vendors']));
  });
});

describe('the schema preflight', () => {
  const productReads = buildSchemaPreflightStatements(RETRACT_PRODUCT_SCHEMA);
  const vendorReads = buildSchemaPreflightStatements(RETRACT_VENDOR_SCHEMA);

  it('is one portable zero-row read per requirement', () => {
    expect(productReads).toHaveLength(Object.keys(RETRACT_PRODUCT_SCHEMA).length);
    expect(vendorReads).toHaveLength(Object.keys(RETRACT_VENDOR_SCHEMA).length);
    for (const q of [...productReads, ...vendorReads])
      expect(q).toMatch(/^SELECT (1|"[a-z_]+"(, "[a-z_]+")*) FROM "[a-z_]+" WHERE 1 = 0;$/);
    expect(productReads).toContain(
      'SELECT "claimed_at", "origin" FROM "integrations" WHERE 1 = 0;',
    );
    expect(productReads).toContain('SELECT 1 FROM "licenses" WHERE 1 = 0;');
  });

  it('passes on the migrated database and returns no row', async () => {
    for (const q of [...productReads, ...vendorReads]) expect(await t.all(q), q).toEqual([]);
  });

  it('fails on a database behind the schema, so the CLI refuses before any write', async () => {
    // Postgres starts from one baseline, so a database behind it is made by dropping a
    // table inside a transaction that is then rolled back. Each read runs under its own
    // savepoint, because a failed statement aborts the transaction around it.
    const failures: string[] = [];
    const rollback = new Error('roll back the dropped table');
    await expect(
      t.transaction(async () => {
        await t.exec('DROP TABLE "product_data_objects" CASCADE');
        for (const q of productReads) {
          await t.exec('SAVEPOINT probe');
          try {
            await t.all(q);
          } catch {
            failures.push(q);
          }
          await t.exec('ROLLBACK TO SAVEPOINT probe');
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(failures).toEqual(['SELECT 1 FROM "product_data_objects" WHERE 1 = 0;']);
    // The table is back.
    expect(await t.all('SELECT 1 FROM "product_data_objects" WHERE 1 = 0')).toEqual([]);
  });
});
