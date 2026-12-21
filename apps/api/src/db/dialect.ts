/**
 * The dialect module (ADR 0065 §2.4, epic AECI-2594).
 *
 * Every SQL construct that differs between SQLite (D1, today) and Postgres (after the
 * flip) lives here. Code outside this file builds its SQL from these helpers, so the
 * flip rewrites this file and not every call site. The SQLite-only ratchet
 * (`scripts/check-sqlite-only-sql.mjs`) exempts this file and bans the tokens elsewhere.
 *
 * Every builder emits, on SQLite, exactly the SQL its call sites wrote by hand before.
 * `dialect.spec.ts` pins each one with a `toSQL()` snapshot.
 *
 * Rules for the builders:
 * - A JS value passed as an operand is a bound parameter. A Drizzle `SQL` or column is
 *   inlined. That is Drizzle's own `sql` template rule.
 * - A JSON path or object key given as a `string` is inlined as a quoted SQL literal,
 *   as the hand-written SQL did, and is checked first so it cannot carry a quote. Pass a
 *   path as `sql\`${path}\`` to bind it instead.
 */

import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';

/** A JSON path: a literal string (inlined), or SQL (a bound value or an expression). */
export type JsonPath = string | SQLWrapper;

const SAFE_PATH = /^\$[A-Za-z0-9_.[\]"$-]*$/;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_SEPARATOR = /^[^'\\]*$/;

function pathSql(path: JsonPath): SQLWrapper {
  if (typeof path !== 'string') return path;
  if (!SAFE_PATH.test(path)) throw new Error(`dialect: unsafe JSON path literal ${path}`);
  return sql.raw(`'${path}'`);
}

function keySql(key: string): SQL {
  if (!SAFE_KEY.test(key)) throw new Error(`dialect: unsafe JSON object key ${key}`);
  return sql.raw(`'${key}'`);
}

function list(parts: readonly unknown[]): SQL {
  return sql.join(
    parts.map((p) => sql`${p}`),
    sql`, `,
  );
}

// ─── AECI-2608: JSON functions ──────────────────────────────────────────────

/**
 * `json_each(doc)`: a table-valued source with one row per element of a JSON array
 * (or member of an object), in a `value` column (`key` for an object). Callers write
 * `IN (SELECT value FROM ${jsonEach(ids)})`. Pass a JSON string (bound) or SQL.
 */
export function jsonEach(doc: unknown): SQL {
  return sql`json_each(${doc})`;
}

/** `json_extract(doc, path)`: the value at `path`, as SQL text, number or NULL. */
export function jsonExtract(doc: unknown, path: JsonPath): SQL {
  return sql`json_extract(${doc}, ${pathSql(path)})`;
}

/** `json_valid(doc)`: 1 when `doc` is well-formed JSON text. */
export function jsonValid(doc: unknown): SQL {
  return sql`json_valid(${doc})`;
}

/** `json_type(doc[, path])`: `'object'`, `'array'`, `'text'`, `'integer'` and so on. */
export function jsonType(doc: unknown, path?: JsonPath): SQL {
  return path === undefined ? sql`json_type(${doc})` : sql`json_type(${doc}, ${pathSql(path)})`;
}

/**
 * `json_object('k1', v1, 'k2', v2, …)`, keys in insertion order. Keys are inlined
 * literals. A value is bound unless it is SQL; pass `sql\`'literal'\`` for an inline
 * string literal.
 */
export function jsonObject(entries: Readonly<Record<string, unknown>>): SQL {
  return sql`json_object(${sql.join(
    Object.entries(entries).map(([k, v]) => sql`${keySql(k)}, ${v}`),
    sql`, `,
  )})`;
}

/** `json_array(a, b, …)`. */
export function jsonArray(...items: readonly unknown[]): SQL {
  return sql`json_array(${list(items)})`;
}

/** The aggregate `json_group_array([distinct] expr)`: one JSON array per group. */
export function jsonGroupArray(expr: unknown, opts: { distinct?: boolean } = {}): SQL {
  return opts.distinct ? sql`json_group_array(distinct ${expr})` : sql`json_group_array(${expr})`;
}

/** `json_set(doc, path1, value1, …)`: `doc` with each path set, created if absent. */
export function jsonSet(doc: unknown, pairs: ReadonlyArray<readonly [JsonPath, unknown]>): SQL {
  return sql`json_set(${doc}, ${sql.join(
    pairs.map(([path, value]) => sql`${pathSql(path)}, ${value}`),
    sql`, `,
  )})`;
}

/** `json_replace(doc, path, value)`: `doc` with `path` overwritten only if present. */
export function jsonReplace(doc: unknown, path: JsonPath, value: unknown): SQL {
  return sql`json_replace(${doc}, ${pathSql(path)}, ${value})`;
}

/** `json_remove(doc, path1, …)`: `doc` without the given paths. */
export function jsonRemove(doc: unknown, paths: readonly JsonPath[]): SQL {
  return sql`json_remove(${doc}, ${sql.join(paths.map(pathSql), sql`, `)})`;
}

/** `json_quote(value)`: `value` as JSON text (a string is quoted, NULL is `null`). */
export function jsonQuote(value: unknown): SQL {
  return sql`json_quote(${value})`;
}

/**
 * `json(value)`: `value` read as JSON, so `json_object` nests it as an object rather
 * than a string. Not an abort sentinel: those belong to the abort helpers (AECI-2604).
 */
export function jsonValue(value: unknown): SQL {
  return sql`json(${value})`;
}

// ─── AECI-2609: dates, aggregates, comparisons and SQL-side ids ─────────────

/** The stored timestamp format, `YYYY-MM-DDTHH:MM:SS.sssZ` (`Date#toISOString()`). */
const ISO_TIMESTAMP_FORMAT = "'%Y-%m-%dT%H:%M:%fZ'";

/**
 * `ts` shifted by `modifier` (an SQLite date modifier such as `'+30 days'`), in the
 * exact stored format `YYYY-MM-DDTHH:MM:SS.sssZ`, so it compares as text with stored
 * timestamps. Bare `datetime()` returns `YYYY-MM-DD HH:MM:SS`, and a space sorts
 * before `T`.
 */
export function isoTimestampShift(ts: unknown, modifier: unknown): SQL {
  return sql`strftime(${sql.raw(ISO_TIMESTAMP_FORMAT)}, ${ts}, ${modifier})`;
}

/**
 * The aggregate `group_concat([distinct] expr[, 'separator'])`. The separator is an
 * inlined literal. SQLite's default separator is a comma. SQLite rejects `distinct`
 * with a separator, so the two never combine here.
 */
export function groupConcat(
  expr: unknown,
  opts: { distinct: true } | { separator?: string } = {},
): SQL {
  if ('distinct' in opts) return sql`group_concat(distinct ${expr})`;
  if (opts.separator === undefined) return sql`group_concat(${expr})`;
  if (!SAFE_SEPARATOR.test(opts.separator)) {
    throw new Error(`dialect: unsafe group_concat separator ${opts.separator}`);
  }
  return sql`group_concat(${expr}, ${sql.raw(`'${opts.separator}'`)})`;
}

/**
 * The smaller of two values, SQLite's two-argument scalar `min(a, b)`, compared BINARY.
 * NULL when either is NULL. Postgres `LEAST` skips NULLs, so the flip must keep the
 * NULL rule if a caller can pass one.
 */
export function scalarMin(a: unknown, b: unknown): SQL {
  return sql`min(${a}, ${b})`;
}

/** The larger of two values, `max(a, b)`. Same NULL rule as {@link scalarMin}. */
export function scalarMax(a: unknown, b: unknown): SQL {
  return sql`max(${a}, ${b})`;
}

/**
 * A fresh v4 uuid per row, built in SQL, for set-based `INSERT … SELECT`s: a bound
 * `crypto.randomUUID()` would repeat across the rows of one statement.
 */
export function randomUuidV4(): SQL {
  return sql`lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))`;
}

/*
 * Boolean columns. They are `integer({ mode: 'boolean' })` on SQLite and become
 * `boolean` on Postgres (ADR 0065 §2.2), where `= 1` is a type error. The SQLite form
 * stays `= 1` / `= 0` on purpose: SQLite uses a partial index only when the query
 * repeats the index's own term, and `page_views` has `WHERE "is_operator" = 1` and
 * `WHERE "is_bot" = 1 …` indexes. `is_bot = true` makes the planner scan instead.
 */

/** `expr = 1`: a boolean column is true. NULL is not true. */
export function isTrue(expr: unknown): SQL {
  return sql`${expr} = 1`;
}

/** `expr = 0`: a boolean column is false. NULL is not false. */
export function isFalse(expr: unknown): SQL {
  return sql`${expr} = 0`;
}

/** `expr is not 1`: a boolean column is false or NULL. */
export function isNotTrue(expr: unknown): SQL {
  return sql`${expr} is not 1`;
}

// ─── AECI-2611: JSON array walks for the legal retention prune ──────────────

/**
 * `json_each(doc, path)`: one row per element of the JSON array at `path` of `doc`, in a
 * `value` column. The two-argument form of {@link jsonEach}. A string `path` is inlined
 * (checked first); pass `sql\`${path}\`` to bind it.
 */
export function jsonEachAt(doc: unknown, path: JsonPath): SQL {
  return sql`json_each(${doc}, ${pathSql(path)})`;
}

/** `json_array_length(doc[, path])`: the element count of the JSON array at `path`. */
export function jsonArrayLength(doc: unknown, path?: JsonPath): SQL {
  return path === undefined
    ? sql`json_array_length(${doc})`
    : sql`json_array_length(${doc}, ${pathSql(path)})`;
}

// ─── AECI-2613: SQL text for the ops scripts ────────────────────────────────

/**
 * `instr(haystack, needle) > 0`: `needle` occurs in `haystack`, case-sensitive, with no
 * pattern characters. `ops:rename-slug` uses it because D1 rejects a long LIKE pattern.
 * Postgres spells it `strpos(haystack, needle) > 0`.
 */
export function containsText(haystack: unknown, needle: unknown): SQL {
  return sql`instr(${haystack}, ${needle}) > 0`;
}

const SQL_TEXT_DIALECT = new SQLiteSyncDialect();

/**
 * A fragment rendered as SQL text, for the ops scripts that hand SQL to
 * `wrangler d1 execute` (`lib/metrics-backfill.ts`, `lib/rename-slug.ts`,
 * `lib/traffic-shadow.ts`). Those scripts write every value in as a quoted literal
 * already, so they pass operands as `sql.raw(…)`. A bound value has no place in that text,
 * so one throws rather than leaving a `?` behind.
 */
export function sqlText(fragment: SQL): string {
  const { sql: text, params } = SQL_TEXT_DIALECT.sqlToQuery(fragment);
  if (params.length > 0) {
    throw new Error(`dialect: sqlText cannot render ${params.length} bound value(s): ${text}`);
  }
  return text;
}

// ─── AECI-2614: table introspection ─────────────────────────────────────────
//
// SQLite keeps its catalogue in `sqlite_master` and gives every ordinary table a hidden
// `rowid`. Postgres has neither: its catalogue is `information_schema` and `pg_class`.
// App code that only needs the list of tables reads it from the Drizzle schema
// (`./schema-tables`), not from the database. These builders are for the reads that
// must ask the live database: the ops CLIs probe a tier that may not have reached a
// migration yet, and the admin System page estimates two big tables' row counts.

const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function identifier(name: string): string {
  if (!SAFE_IDENTIFIER.test(name)) throw new Error(`dialect: unsafe identifier ${name}`);
  return name;
}

/**
 * A cheap row-count estimate for one table, as a scalar SQL expression that reads a
 * handful of rows. Never NULL: an empty table reads 0.
 *
 * SQLite: `max(rowid) − min(rowid) + 1`, as two scalar subqueries so each is one b-tree
 * edge probe (SQLite's min/max shortcut applies only to a query with one aggregate). An
 * upper bound: exact while rows are only appended or pruned from the oldest end, high
 * by any row deleted from the middle.
 *
 * Postgres arm, for the flip: `(SELECT greatest(reltuples, 0)::bigint FROM pg_class
 * WHERE oid = to_regclass('<table>'))`, the planner's estimate as of the last
 * `ANALYZE` or autovacuum. It is neither an upper nor a lower bound.
 */
export function tableRowEstimate(table: string): SQL {
  const t = sql.identifier(identifier(table));
  return sql`coalesce((SELECT max(rowid) FROM ${t}) - (SELECT min(rowid) FROM ${t}) + 1, 0)`;
}

/**
 * SQL text for a CLI to run through `wrangler d1 execute --command`: one row with a
 * `name` column when `table` exists on the live database, none when it does not.
 *
 * Postgres arm: `SELECT table_name AS "name" FROM information_schema.tables WHERE
 * table_schema = current_schema() AND table_name = '<table>';`.
 */
export function tableExistsQuery(table: string): string {
  return `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '${identifier(table)}';`;
}

/**
 * SQL text for a CLI: one row with an `sql` column holding the table's `CREATE TABLE`
 * text, none when the table does not exist. SQLite appends each `ADD COLUMN` to that
 * text, so a caller tests it for a column a later migration added.
 *
 * Postgres keeps no `CREATE TABLE` text. The flip replaces each DDL read with
 * {@link columnExistsQuery} probes for the columns its caller tests.
 */
export function tableDdlQuery(table: string): string {
  return `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '${identifier(table)}';`;
}

/**
 * SQL text for a CLI: one row with a `name` column when `table` has `column` on the
 * live database, none when it does not.
 *
 * Postgres arm: `SELECT column_name AS "name" FROM information_schema.columns WHERE
 * table_schema = current_schema() AND table_name = '<table>' AND column_name = '<column>';`.
 */
export function columnExistsQuery(table: string, column: string): string {
  return `SELECT "name" FROM pragma_table_info('${identifier(table)}') WHERE "name" = '${identifier(column)}';`;
}

// ─── AECI-2612: SQL text with values inlined, and instants ──────────────────

/**
 * One statement as SQLite text, every bound value written in as a literal. The retract
 * CLIs (`scripts/retract-product.ts`, `scripts/retract-vendor.ts`) hand their plan to
 * `wrangler d1 execute --command`, which takes text and no parameters. Drizzle's own
 * inliner does the quoting: a string doubles its single quotes, a number is written as
 * is. Pass no `null` and no boolean: write `NULL`, `1` or `0` in the SQL itself.
 * {@link sqlText} is the strict twin for callers that bind nothing.
 */
export function renderSqlText(query: SQLWrapper): string {
  return SQL_TEXT_DIALECT.sqlToQuery(query.getSQL().inlineParams()).sql;
}

/**
 * `julianday(expr)`: an ISO timestamp as a number that orders by instant. NULL when the
 * text does not parse, so a caller can treat an unparseable value on its own terms.
 */
export function timestampInstant(expr: unknown): SQL {
  return sql`julianday(${expr})`;
}

/**
 * The database clock at the statement, in the stored format `YYYY-MM-DDTHH:MM:SS.sssZ`.
 * The commit's own time, not the caller's, so a watermark read cannot miss the row.
 */
export function isoTimestampNow(): SQL {
  return sql`strftime(${sql.raw(ISO_TIMESTAMP_FORMAT)}, 'now')`;
}
