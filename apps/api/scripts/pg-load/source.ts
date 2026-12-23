/**
 * The SQLite side of pg-load (AECI-2641, DRAFT, AECI-2594).
 *
 * A `wrangler d1 export` file is SQLite SQL: a `PRAGMA defer_foreign_keys` line, then each
 * table's CREATE TABLE followed by its INSERTs. It is loaded into an in-memory database
 * with the better-sqlite3 the repo already has. Foreign keys stay off there, so the
 * export's table order does not matter (the 2026-10 move hoisted CREATE TABLEs only
 * because D1 enforces them on import).
 *
 * Values are read with their `typeof()` storage class. Text is read as its bytes
 * (`CAST(x AS BLOB)`), so invalid UTF-8 and U+0000 reach the checks instead of being
 * replaced on the way out.
 */
import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';

import { quoteIdent } from './catalog';
import { byteOrder, decodeUtf8, type SourceValue, type SqliteStorage } from './convert';

/** D1 internals that never move: `_cf_*`, the D1 migration ledger and SQLite's own tables. */
export function isInternalTable(name: string): boolean {
  return name.startsWith('_cf_') || name === 'd1_migrations' || name.startsWith('sqlite_');
}

export interface SourceTable {
  name: string;
  columns: string[];
  /** Primary-key columns in key order. Empty when the table has none: then `rowid` is used. */
  primaryKey: string[];
}

export interface Utf8Problem {
  line: number;
  /** 1-based byte offset in the line. */
  column: number;
}

export interface SourceDb {
  db: Database.Database;
  tables: Map<string, SourceTable>;
  /** Places in the export file that are not valid UTF-8 (the first 20). */
  fileUtf8Problems: Utf8Problem[];
  /** Views, triggers and virtual tables in the export. The loader moves none of them. */
  otherObjects: string[];
  bytes: number;
}

function utf8SequenceLength(b: number): number {
  if (b < 0x80) return 1;
  if (b >= 0xc2 && b <= 0xdf) return 2;
  if (b >= 0xe0 && b <= 0xef) return 3;
  if (b >= 0xf0 && b <= 0xf4) return 4;
  return 0;
}

/** Find invalid UTF-8 in a buffer: 1-based line and byte column, the first `limit`. */
export function findInvalidUtf8(buf: Buffer, limit = 20): Utf8Problem[] {
  if (decodeUtf8(buf) !== null) return [];
  const out: Utf8Problem[] = [];
  let line = 1;
  let lineStart = 0;
  let i = 0;
  while (i < buf.length && out.length < limit) {
    const b = buf[i]!;
    if (b === 0x0a) {
      line++;
      lineStart = i + 1;
      i++;
      continue;
    }
    const len = utf8SequenceLength(b);
    if (len === 0 || i + len > buf.length || decodeUtf8(buf.subarray(i, i + len)) === null) {
      out.push({ line, column: i - lineStart + 1 });
      i++;
      continue;
    }
    i += len;
  }
  return out;
}

/** Load a `wrangler d1 export` file into an in-memory SQLite database. */
export function openExport(path: string): SourceDb {
  return openExportSql(readFileSync(path));
}

export function openExportSql(buf: Buffer): SourceDb {
  const fileUtf8Problems = findInvalidUtf8(buf);
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  // Invalid bytes become U+FFFD here. The file-level check above has already recorded
  // them, so preflight still fails on them.
  db.exec(new TextDecoder('utf-8').decode(buf));

  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') ORDER BY type, name`,
    )
    .all() as { type: string; name: string; sql: string | null }[];
  const tables = new Map<string, SourceTable>();
  const otherObjects: string[] = [];
  for (const o of objects) {
    if (isInternalTable(o.name)) continue;
    if (o.type !== 'table' || /^CREATE\s+VIRTUAL/i.test(o.sql ?? '')) {
      otherObjects.push(`${o.type} ${o.name}`);
      continue;
    }
    const info = db.prepare(`PRAGMA table_info(${quoteIdent(o.name)})`).all() as {
      name: string;
      pk: number;
    }[];
    tables.set(o.name, {
      name: o.name,
      columns: info.map((c) => c.name),
      primaryKey: info
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
    });
  }
  return { db, tables, fileUtf8Problems, otherObjects, bytes: buf.length };
}

export function sourceTableNames(src: SourceDb): string[] {
  return [...src.tables.keys()].sort(byteOrder);
}

export interface SourceRow {
  /** The row's primary key, for reports: `id=abc`, `a=1,b=2`, or `rowid=7` with no key. */
  key: string;
  values: SourceValue[];
}

/**
 * Iterate a table's rows, reading `columns` in the order given (the target's order).
 * Every column must exist in the source. Preflight checks that first.
 */
export function* iterateRows(
  src: SourceDb,
  table: string,
  columns: readonly string[],
): Generator<SourceRow> {
  const t = src.tables.get(table);
  if (!t) throw new Error(`The export has no table ${table}.`);
  const keyCols = t.primaryKey.length ? t.primaryKey : ['rowid'];
  const select = [
    ...columns.flatMap((c) => {
      const q = quoteIdent(c);
      return [
        `typeof(${q})`,
        `CASE WHEN typeof(${q}) = 'text' THEN CAST(${q} AS BLOB) ELSE ${q} END`,
      ];
    }),
    ...keyCols.map((c) => (c === 'rowid' ? 'rowid' : `CAST(${quoteIdent(c)} AS TEXT)`)),
  ].join(', ');
  const stmt = src.db
    .prepare(`SELECT ${select} FROM ${quoteIdent(table)}`)
    .raw(true)
    .safeIntegers(true);
  for (const raw of stmt.iterate() as Iterable<unknown[]>) {
    const values: SourceValue[] = [];
    for (let i = 0; i < columns.length; i++) {
      values.push({
        storage: raw[2 * i] as SqliteStorage,
        value: raw[2 * i + 1] as SourceValue['value'],
      });
    }
    const keyParts = keyCols.map((c, i) => `${c}=${String(raw[2 * columns.length + i])}`);
    yield { key: keyParts.join(','), values };
  }
}

export function sourceCount(src: SourceDb, table: string): number {
  const row = src.db
    .prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`)
    .safeIntegers(false)
    .get() as { n: number };
  return Number(row.n);
}
