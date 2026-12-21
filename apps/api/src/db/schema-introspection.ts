/**
 * The Drizzle schema's own table, column and foreign-key list (AECI-2612, ADR 0065 §2.4).
 *
 * Code that needs to know "does table X exist" or "which foreign keys point at table Y"
 * reads it here, from `db/schema.ts`, and not from the live database. `sqlite_master`
 * and `CREATE TABLE` text are SQLite-only, and Postgres answers neither. The flip changes
 * only the `getTableConfig` import below (`drizzle-orm/pg-core`).
 *
 * The schema is the code's truth, not a tier's. A caller that writes to a deployed tier
 * first proves the tier carries what the schema names, with a read that names every
 * table and column it relies on (`buildSchemaPreflightStatements` in
 * `lib/retract-product.ts`). A tier behind the schema then fails that read before any
 * write. `schema-tables.spec.ts` proves the schema declares the migrated database's
 * tables, and `retract-schema-facts.spec.ts` its columns and foreign keys.
 */

import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';

import { SCHEMA_TABLES } from './schema-tables';

/** One foreign key, one row per column pair. `onDelete` is lower-case, as in DDL. */
export interface SchemaForeignKey {
  tableFrom: string;
  columnFrom: string;
  tableTo: string;
  columnTo: string;
  onDelete: 'cascade' | 'set null' | 'restrict' | 'set default' | 'no action';
}

/** Every table `schema.ts` exports, by SQL name. The map lives in `./schema-tables`. */
export function schemaTables(): ReadonlyMap<string, SQLiteTable> {
  return SCHEMA_TABLES;
}

/** Does `schema.ts` declare this table? */
export function schemaHasTable(table: string): boolean {
  return schemaTables().has(table);
}

/** The SQL column names of a table, in declaration order. Empty for an unknown table. */
export function schemaColumns(table: string): string[] {
  const t = schemaTables().get(table);
  return t ? getTableConfig(t).columns.map((c) => c.name) : [];
}

/** Does `schema.ts` declare this table with every one of these columns? */
export function schemaHasColumns(table: string, columns: readonly string[]): boolean {
  const have = new Set(schemaColumns(table));
  return have.size > 0 && columns.every((c) => have.has(c));
}

/** Every foreign key `schema.ts` declares, inline or in a table's extra config. */
export function schemaForeignKeys(): SchemaForeignKey[] {
  const out: SchemaForeignKey[] = [];
  for (const [name, table] of schemaTables()) {
    for (const fk of getTableConfig(table).foreignKeys) {
      const ref = fk.reference();
      const tableTo = getTableConfig(ref.foreignTable).name;
      ref.columns.forEach((col, i) => {
        out.push({
          tableFrom: name,
          columnFrom: col.name,
          tableTo,
          columnTo: ref.foreignColumns[i]?.name ?? '',
          onDelete: fk.onDelete ?? 'no action',
        });
      });
    }
  }
  return out;
}

/** `table.column` for every foreign key into one of `tables`, sorted, without repeats. */
export function foreignKeysInto(tables: Iterable<string>): string[] {
  const into = new Set(tables);
  const keys = schemaForeignKeys()
    .filter((fk) => into.has(fk.tableTo))
    .map((fk) => `${fk.tableFrom}.${fk.columnFrom}`);
  return [...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
