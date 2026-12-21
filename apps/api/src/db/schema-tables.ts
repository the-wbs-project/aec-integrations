/**
 * Every table the Drizzle schema declares, by its SQL name (AECI-2614, ADR 0065 §2.4).
 *
 * App code that needs the list of tables reads it here, not from the database's own
 * catalogue: `sqlite_master` exists only on SQLite. The schema and the migrated
 * database agree, because drizzle-kit generates every migration from `./schema`;
 * `schema-tables.spec.ts` asserts that they match on the test harness.
 *
 * A deployed tier applies its migrations before the Worker deploys
 * (`docs/migrations.md` §0), so every table named here exists there. A table on the
 * database that the schema does not declare is not listed.
 */

import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';

import * as schema from './schema';

/**
 * Every schema table, by its SQL name (AECI-2612). The one walk over `./schema`:
 * {@link SCHEMA_TABLE_NAMES} and `./schema-introspection` both read this map.
 */
export const SCHEMA_TABLES: ReadonlyMap<string, SQLiteTable> = new Map(
  (Object.values(schema) as unknown[])
    .filter((value): value is SQLiteTable => is(value, SQLiteTable))
    .map((table) => [getTableConfig(table).name, table] as const),
);

/** Every schema table's SQL name, in BINARY order (table names are identifiers). */
export const SCHEMA_TABLE_NAMES: readonly string[] = Object.freeze(
  [...SCHEMA_TABLES.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
);
