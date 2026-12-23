/**
 * Read the target Postgres catalog for pg-load (AECI-2641, DRAFT, AECI-2594).
 *
 * The target drives conversion, so everything the loader needs comes from here: tables,
 * column types and nullability, foreign keys (for the load order and verify), CHECK
 * constraints (for verify) and the sequences behind identity and serial columns.
 * Generated (computed) columns are left out: they cannot be loaded and are recomputed.
 */
import type pg from 'pg';

import { byteOrder, type TargetColumn } from './convert';

export interface TargetForeignKey {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  deferrable: boolean;
}

export interface TargetCheck {
  name: string;
  table: string;
  /** The boolean expression inside `CHECK (...)`. */
  expression: string;
}

export interface TargetSequence {
  table: string;
  column: string;
  /** Schema-qualified, quoted, ready for `setval`. */
  sequence: string;
  start: string;
}

export interface TargetCatalog {
  schema: string;
  /** Table name to its loadable columns, in `attnum` order. */
  tables: Map<string, TargetColumn[]>;
  foreignKeys: TargetForeignKey[];
  checks: TargetCheck[];
  sequences: TargetSequence[];
}

export function quoteIdent(name: string): string {
  return `"${name.split('"').join('""')}"`;
}

export function qualified(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

export async function readTargetCatalog(client: pg.Client, schema: string): Promise<TargetCatalog> {
  const cols = await client.query<{
    table_name: string;
    column_name: string;
    udt_name: string;
    is_nullable: string;
    character_maximum_length: number | null;
  }>(
    `SELECT c.table_name, c.column_name, c.udt_name, c.is_nullable, c.character_maximum_length
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER'
      ORDER BY c.table_name, c.ordinal_position`,
    [schema],
  );
  const tables = new Map<string, TargetColumn[]>();
  for (const r of cols.rows) {
    const list = tables.get(r.table_name) ?? [];
    list.push({
      name: r.column_name,
      udtName: r.udt_name,
      nullable: r.is_nullable === 'YES',
      maxLength: r.character_maximum_length === null ? null : Number(r.character_maximum_length),
    });
    tables.set(r.table_name, list);
  }

  const fks = await client.query<{
    name: string;
    tbl: string;
    ref: string;
    cols: string[];
    refcols: string[];
    deferrable: boolean;
  }>(
    `SELECT con.conname AS name, c.relname AS tbl, rc.relname AS ref, con.condeferrable AS deferrable,
            ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS cols,
            ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS refcols
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class rc ON rc.oid = con.confrelid
      WHERE con.contype = 'f' AND n.nspname = $1
      ORDER BY c.relname, con.conname`,
    [schema],
  );

  const checks = await client.query<{ name: string; tbl: string; def: string }>(
    `SELECT con.conname AS name, c.relname AS tbl, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.contype = 'c' AND n.nspname = $1
      ORDER BY c.relname, con.conname`,
    [schema],
  );

  const seqs = await client.query<{ tbl: string; col: string; seq: string; start: string }>(
    `SELECT c.relname AS tbl, a.attname AS col, s.seqrelid::regclass::text AS seq,
            s.seqstart::text AS start
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_depend d ON d.refobjid = c.oid AND d.refobjsubid = a.attnum
                        AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
       JOIN pg_sequence s ON s.seqrelid = d.objid
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attname`,
    [schema],
  );

  return {
    schema,
    tables,
    foreignKeys: fks.rows.map((r) => ({
      name: r.name,
      table: r.tbl,
      columns: r.cols,
      refTable: r.ref,
      refColumns: r.refcols,
      deferrable: r.deferrable,
    })),
    checks: checks.rows.map((r) => ({
      name: r.name,
      table: r.tbl,
      expression: checkExpression(r.def),
    })),
    sequences: seqs.rows.map((r) => ({
      table: r.tbl,
      column: r.col,
      sequence: r.seq,
      start: r.start,
    })),
  };
}

/** `CHECK ((a > 0)) NOT VALID` to `(a > 0)`. */
export function checkExpression(def: string): string {
  return def
    .replace(/^CHECK\s*/i, '')
    .replace(/\s+NOT VALID\s*$/i, '')
    .replace(/\s+NO INHERIT\s*$/i, '');
}

export type LoadOrder =
  | { ok: true; order: string[]; deferred: string[] }
  | { ok: false; cycle: string[] };

/**
 * Parents before children, from the catalog's foreign keys. A self-reference is ignored:
 * Postgres checks a row-level FK at the end of each COPY statement, so a table may hold
 * rows that point at later rows of the same table. Ties are broken by byte order, so the
 * order is stable. A cycle between tables is allowed only when every FK on it is
 * DEFERRABLE: those tables go last, in byte order, and the load defers the constraints.
 */
export function loadOrder(tables: readonly string[], fks: readonly TargetForeignKey[]): LoadOrder {
  const known = new Set(tables);
  const parents = new Map<string, Set<string>>();
  for (const t of tables) parents.set(t, new Set());
  for (const fk of fks) {
    if (fk.table === fk.refTable || !known.has(fk.table) || !known.has(fk.refTable)) continue;
    parents.get(fk.table)!.add(fk.refTable);
  }
  const order: string[] = [];
  const done = new Set<string>();
  for (;;) {
    const ready = [...parents.keys()]
      .filter((t) => !done.has(t) && [...parents.get(t)!].every((p) => done.has(p)))
      .sort(byteOrder);
    if (ready.length === 0) break;
    for (const t of ready) {
      order.push(t);
      done.add(t);
    }
  }
  const rest = tables.filter((t) => !done.has(t)).sort(byteOrder);
  if (rest.length === 0) return { ok: true, order, deferred: [] };
  const restSet = new Set(rest);
  const blocking = fks.filter(
    (fk) => fk.table !== fk.refTable && restSet.has(fk.table) && restSet.has(fk.refTable),
  );
  if (blocking.every((fk) => fk.deferrable)) {
    return { ok: true, order: [...order, ...rest], deferred: rest };
  }
  return { ok: false, cycle: rest };
}
