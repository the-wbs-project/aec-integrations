/**
 * Catalog reads for specs that used SQLite's `sqlite_master` and pragmas (AECI-2624).
 *
 * - `catalogDdl` stands in for a table's stored `CREATE TABLE` text, which Postgres does
 *   not keep. The retract oracles parse that text for a column name and its type.
 * - `withoutForeignKeys` stands in for `PRAGMA foreign_keys = OFF`: no key is checked
 *   and no cascade fires, so every row that goes was removed by an explicit statement.
 * - `foreignKeyCheck` stands in for `PRAGMA foreign_key_check`: the rows that break a
 *   key. Postgres checks keys as rows change, so a row can break one only while
 *   `withoutForeignKeys` holds the checks off.
 */

import type { TestDb } from './d1';

/**
 * A `CREATE TABLE` text for `table` built from `information_schema.columns`: each column
 * quoted, then its type. `undefined` when the table does not exist.
 */
export async function catalogDdl(t: TestDb, table: string): Promise<string | undefined> {
  const row = await t.get<{ sql: string }>(
    `SELECT 'CREATE TABLE "' || table_name || '" (' ||
            string_agg('"' || column_name || '" ' || data_type, ', ' ORDER BY ordinal_position) ||
            ')' AS "sql"
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ?
      GROUP BY table_name`,
    table,
  );
  return row?.sql;
}

/**
 * Run `fn` with every foreign-key check and cascade off, on the worker's connection.
 * `session_replication_role = replica` skips the triggers Postgres enforces keys with.
 * The test database runs as a superuser, which the setting needs.
 */
export async function withoutForeignKeys<T>(t: TestDb, fn: () => Promise<T>): Promise<T> {
  await t.exec('SET session_replication_role = replica');
  try {
    return await fn();
  } finally {
    await t.exec('SET session_replication_role = DEFAULT');
  }
}

/** One foreign key that some rows break, and how many rows break it. */
export interface ForeignKeyViolation {
  table: string;
  constraint: string;
  rows: number;
}

/**
 * Every foreign key some row breaks: a row whose key columns are all set and match no
 * row of the parent table (MATCH SIMPLE, as every key here is). Empty when none.
 */
export async function foreignKeyCheck(t: TestDb): Promise<ForeignKeyViolation[]> {
  const keys = await t.all<{
    constraint: string;
    child: string;
    parent: string;
    child_cols: string[];
    parent_cols: string[];
  }>(
    `SELECT c.conname AS "constraint", src.relname AS child, dst.relname AS parent,
            array_agg(sa.attname::text ORDER BY k.ord) AS child_cols,
            array_agg(da.attname::text ORDER BY k.ord) AS parent_cols
       FROM pg_constraint c
       JOIN pg_class src ON src.oid = c.conrelid
       JOIN pg_class dst ON dst.oid = c.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(src_att, dst_att, ord)
       JOIN pg_attribute sa ON sa.attrelid = c.conrelid AND sa.attnum = k.src_att
       JOIN pg_attribute da ON da.attrelid = c.confrelid AND da.attnum = k.dst_att
      WHERE c.contype = 'f' AND n.nspname = current_schema()
      GROUP BY c.conname, src.relname, dst.relname`,
  );
  const out: ForeignKeyViolation[] = [];
  for (const key of keys) {
    const set = key.child_cols.map((col) => `c."${col}" IS NOT NULL`).join(' AND ');
    const match = key.child_cols
      .map((col, i) => `p."${key.parent_cols[i]}" = c."${col}"`)
      .join(' AND ');
    const row = await t.get<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${key.child}" c
        WHERE ${set} AND NOT EXISTS (SELECT 1 FROM "${key.parent}" p WHERE ${match})`,
    );
    if (row && row.n > 0) out.push({ table: key.child, constraint: key.constraint, rows: row.n });
  }
  return out;
}

/**
 * A subquery with one row per foreign-key column, in the columns of SQLite's
 * `pragma_foreign_key_list` joined to `sqlite_master`: `name` (the child table), `from`,
 * `table` (the parent), `to`, and `on_delete` / `on_update` in SQLite's spelling
 * (`CASCADE`, `SET NULL`, `RESTRICT`, `SET DEFAULT`, `NO ACTION`). Use it as
 * `FROM ${FOREIGN_KEYS_SQL} f`.
 */
export const FOREIGN_KEYS_SQL = `(SELECT src.relname::text AS name, sa.attname::text AS "from",
    dst.relname::text AS "table", da.attname::text AS "to",
    ${fkAction('confdeltype')} AS on_delete, ${fkAction('confupdtype')} AS on_update
   FROM pg_constraint c
   JOIN pg_class src ON src.oid = c.conrelid
   JOIN pg_class dst ON dst.oid = c.confrelid
   JOIN pg_namespace n ON n.oid = src.relnamespace
   CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(src_att, dst_att)
   JOIN pg_attribute sa ON sa.attrelid = c.conrelid AND sa.attnum = k.src_att
   JOIN pg_attribute da ON da.attrelid = c.confrelid AND da.attnum = k.dst_att
  WHERE c.contype = 'f' AND n.nspname = current_schema())`;

function fkAction(column: string): string {
  return `(CASE c.${column} WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'r' THEN 'RESTRICT'
    WHEN 'd' THEN 'SET DEFAULT' ELSE 'NO ACTION' END)`;
}

/**
 * The CHECK constraints on `table`, as Postgres prints them (`pg_get_constraintdef`),
 * ordered by name. Stands in for reading CHECKs out of `sqlite_master.sql`.
 */
export async function checkConstraints(t: TestDb, table: string): Promise<string[]> {
  const rows = await t.all<{ def: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'c' AND n.nspname = current_schema() AND r.relname = ?
      ORDER BY c.conname`,
    table,
  );
  return rows.map((r) => r.def);
}
