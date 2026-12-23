/**
 * The dialect module (ADR 0065 §2.4, epic AECI-2594).
 *
 * Every SQL construct that is engine-specific lives here: JSON functions, dates,
 * aggregates, comparisons, boolean tests, random ids, introspection and SQL text for the
 * ops scripts. Phase 1 put each construct behind a builder here while the store was D1
 * (SQLite). The flip (AECI-2621) gave every builder its Postgres body and deleted the
 * SQLite one. Code outside this file builds its SQL from these helpers.
 *
 * Rules for the builders:
 * - A JS value passed as an operand is a bound parameter, cast to a type Postgres can
 *   infer (`$1::text`, `$1::bigint`, `$1::jsonb`, ...). Postgres cannot infer the type of a
 *   bare parameter inside a polymorphic function such as `jsonb_build_object`. A Drizzle
 *   `SQL` or column is inlined, as Drizzle's own `sql` template does.
 * - A JSON path is SQLite's path syntax (`$.a.b`, `$[0]`, `$.a[1].b`), which is also SQL/JSON
 *   path syntax, so it is used as a `jsonpath` in strict mode with errors silenced: a
 *   missing key reads NULL, as SQLite's did. A path given as a `string` is inlined as a
 *   quoted literal and is checked first so it cannot carry a quote. Pass a path as
 *   `sql\`${path}\`` to bind it.
 * - JSON results are `jsonb`. The client parses no JSON (`db/client.ts`), so a JSON
 *   expression in a select reaches JS as text, as it did on D1, and a Drizzle `json` or
 *   `jsonb` column still maps to an object. `jsonb` orders an object's keys by length then
 *   bytes, and prints `{"a": 1}` with a space, so JSON text differs from SQLite's.
 */

import { is, Param, Placeholder, sql, SQL, type SQLWrapper } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/** A JSON path: a literal string (inlined), or SQL (a bound value or an expression). */
export type JsonPath = string | SQLWrapper;

const SAFE_PATH = /^\$[A-Za-z0-9_.[\]"$-]*$/;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_SEPARATOR = /^[^'\\]*$/;

function isSqlLike(value: unknown): value is SQLWrapper {
  return (
    value !== null &&
    typeof value === 'object' &&
    (is(value, SQL) ||
      is(value, Param) ||
      is(value, Placeholder) ||
      typeof (value as { getSQL?: unknown }).getSQL === 'function')
  );
}

/**
 * An operand with a type Postgres can infer. SQL and columns pass through. A JS value is
 * bound and cast by its JS type: a string to `text`, an integer to `bigint`, any other
 * number to `double precision`, a boolean to `boolean`, an object or array to `jsonb`.
 * `null` and `undefined` become `NULL`.
 */
export function typed(value: unknown): SQL {
  if (isSqlLike(value)) return sql`${value}`;
  if (value === null || value === undefined) return sql`NULL`;
  switch (typeof value) {
    case 'string':
      return sql`${value}::text`;
    case 'number':
      return Number.isInteger(value) ? sql`${value}::bigint` : sql`${value}::double precision`;
    case 'bigint':
      return sql`${String(value)}::bigint`;
    case 'boolean':
      return sql`${value}::boolean`;
    default:
      return sql`${JSON.stringify(value)}::jsonb`;
  }
}

/** A JSON document as `jsonb`: a string is bound and parsed, SQL is cast. */
function doc(value: unknown): SQL {
  if (isSqlLike(value)) return sql`(${value})::jsonb`;
  if (typeof value === 'string') return sql`${value}::jsonb`;
  return typed(value);
}

/** A value as `jsonb`, the way SQLite's `json_set` stored it: SQL through `to_jsonb`. */
function jsonbValue(value: unknown): SQL {
  if (isSqlLike(value)) return sql`to_jsonb(${value})`;
  if (value === null || value === undefined) return sql`'null'::jsonb`;
  if (typeof value === 'object') return sql`${JSON.stringify(value)}::jsonb`;
  return sql`to_jsonb(${typed(value)})`;
}

/** A JSON path as a strict `jsonpath`. */
function jsonPath(path: JsonPath): SQL {
  if (typeof path !== 'string') return sql`('strict ' || ${path})::jsonpath`;
  if (!SAFE_PATH.test(path)) throw new Error(`dialect: unsafe JSON path literal ${path}`);
  return sql.raw(`'strict ${path}'::jsonpath`);
}

/**
 * A JSON path as a `text[]` of keys, for `jsonb_set` and `#-`. A literal `$.a[1].b`
 * becomes `'{a,1,b}'`. A bound path is split in SQL on `.`, `[` and `]`.
 */
function keyArray(path: JsonPath): SQL {
  if (typeof path !== 'string') {
    return sql`array_remove(regexp_split_to_array(regexp_replace(${path}::text, '^\\$\\.?', ''), '[.\\[\\]]+'), '')`;
  }
  if (!SAFE_PATH.test(path)) throw new Error(`dialect: unsafe JSON path literal ${path}`);
  const keys = path
    .replace(/^\$\.?/, '')
    .split(/[.[\]]+/)
    .filter(Boolean)
    .map((k) => k.replace(/^"(.*)"$/, '$1'));
  return sql.raw(`'{${keys.map((k) => `"${k}"`).join(',')}}'::text[]`);
}

/** The `jsonb` value at `path` of `doc`, or NULL when it is absent. `$` is the whole doc. */
function jsonAt(document: unknown, path?: JsonPath): SQL {
  if (path === undefined || path === '$') return doc(document);
  return sql`jsonb_path_query_first(${doc(document)}, ${jsonPath(path)}, '{}'::jsonb, true)`;
}

function keySql(key: string): SQL {
  if (!SAFE_KEY.test(key)) throw new Error(`dialect: unsafe JSON object key ${key}`);
  return sql.raw(`'${key}'`);
}

// ─── AECI-2608: JSON functions ──────────────────────────────────────────────

/**
 * A table-valued source with one row per element of a JSON array, in a `value` column of
 * type `text` (a string element unquoted, any other element as JSON text). Callers write
 * `IN (SELECT value FROM ${jsonEach(ids)})`. Pass a JSON string (bound) or SQL. Compare
 * `value` with a text column, or cast it.
 */
export function jsonEach(document: unknown): SQL {
  return sql`jsonb_array_elements_text(${doc(document)})`;
}

/** The value at `path`, as text: a string unquoted, an object or array as JSON text,
 *  NULL when absent or JSON null. */
export function jsonExtract(document: unknown, path: JsonPath): SQL {
  return sql`(${jsonAt(document, path)} #>> '{}')`;
}

/** True when `doc` is well-formed JSON. A `jsonb` column always is. */
export function jsonValid(document: unknown): SQL {
  if (typeof document === 'string') return sql`(${document}::text IS JSON)`;
  return sql`((${document}) IS JSON)`;
}

/**
 * The JSON type of `doc` (or of the value at `path`) under SQLite's names, which the
 * callers compare with: `'object'`, `'array'`, `'text'`, `'integer'`, `'real'`,
 * `'true'`, `'false'` or `'null'`. NULL when the path is absent.
 */
export function jsonType(document: unknown, path?: JsonPath): SQL {
  const v = jsonAt(document, path);
  return sql`(CASE jsonb_typeof(${v})
    WHEN 'string' THEN 'text'
    WHEN 'number' THEN CASE WHEN (${v})::numeric = trunc((${v})::numeric) THEN 'integer' ELSE 'real' END
    WHEN 'boolean' THEN CASE WHEN (${v})::boolean THEN 'true' ELSE 'false' END
    ELSE jsonb_typeof(${v}) END)`;
}

/**
 * `jsonb_build_object('k1', v1, 'k2', v2, …)`. Keys are inlined literals. A value is bound
 * (and typed) unless it is SQL; pass `sql\`'literal'\`` for an inline string literal.
 */
export function jsonObject(entries: Readonly<Record<string, unknown>>): SQL {
  return sql`jsonb_build_object(${sql.join(
    Object.entries(entries).map(([k, v]) => sql`${keySql(k)}, ${typed(v)}`),
    sql`, `,
  )})`;
}

/** `jsonb_build_array(a, b, …)`. */
export function jsonArray(...items: readonly unknown[]): SQL {
  return sql`jsonb_build_array(${sql.join(items.map(typed), sql`, `)})`;
}

/**
 * The aggregate: one JSON array per group, `[]` for a group of no rows, as SQLite's
 * `json_group_array` gave (Postgres's `jsonb_agg` gives NULL there).
 */
export function jsonGroupArray(expr: unknown, opts: { distinct?: boolean } = {}): SQL {
  return opts.distinct
    ? sql`coalesce(jsonb_agg(distinct ${expr}), '[]'::jsonb)`
    : sql`coalesce(jsonb_agg(${expr}), '[]'::jsonb)`;
}

/** `doc` with each path set, created when its parent exists. NULL doc stays NULL. */
export function jsonSet(
  document: unknown,
  pairs: ReadonlyArray<readonly [JsonPath, unknown]>,
): SQL {
  let out = doc(document);
  for (const [path, value] of pairs) {
    out = sql`jsonb_set(${out}, ${keyArray(path)}, ${jsonbValue(value)}, true)`;
  }
  return out;
}

/** `doc` with `path` overwritten only if present. */
export function jsonReplace(document: unknown, path: JsonPath, value: unknown): SQL {
  return sql`jsonb_set(${doc(document)}, ${keyArray(path)}, ${jsonbValue(value)}, false)`;
}

/** `doc` without the given paths. */
export function jsonRemove(document: unknown, paths: readonly JsonPath[]): SQL {
  let out = doc(document);
  for (const path of paths) out = sql`(${out} #- ${keyArray(path)})`;
  return out;
}

/** `value` as JSON (a string is quoted, NULL is `null`). */
export function jsonQuote(value: unknown): SQL {
  return jsonbValue(value);
}

/** `value` read as JSON, so `jsonObject` nests it as an object rather than a string. */
export function jsonValue(value: unknown): SQL {
  return doc(value);
}

// ─── AECI-2609: dates, aggregates, comparisons and SQL-side ids ─────────────

/** The stored timestamp format, `YYYY-MM-DDTHH:MM:SS.sssZ` (`Date#toISOString()`). */
const ISO_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/**
 * A timestamp in the stored text format: `to_char` in UTC with milliseconds and a `Z`,
 * so it compares as text with stored timestamps.
 */
function isoText(instant: SQL): SQL {
  return sql`to_char((${instant}) AT TIME ZONE 'UTC', ${sql.raw(ISO_FORMAT)})`;
}

/**
 * The safe date cast (AECI-2621): `expr` as a `timestamptz`, or NULL when it does not
 * parse, as SQLite's `julianday` and `strftime` returned NULL. `'now'` parses.
 */
export function safeTimestamp(expr: unknown): SQL {
  const t = typed(expr);
  return sql`(CASE WHEN pg_input_is_valid(${t}, 'timestamptz') THEN (${t})::timestamptz END)`;
}

/**
 * `ts` shifted by `modifier` (an interval such as `'+30 days'` or `'-1 hour'`, SQLite's
 * modifier spelling, which Postgres reads as an interval), in the stored format, so it
 * compares as text with stored timestamps. NULL when `ts` does not parse.
 */
export function isoTimestampShift(ts: unknown, modifier: unknown): SQL {
  return isoText(sql`${safeTimestamp(ts)} + (${typed(modifier)})::interval`);
}

/**
 * The aggregate `string_agg([distinct] expr::text, separator)`. The separator is an
 * inlined literal, a comma by default, as D1's aggregate used.
 */
export function groupConcat(
  expr: unknown,
  opts: { distinct: true } | { separator?: string } = {},
): SQL {
  if ('distinct' in opts) return sql`string_agg(distinct (${expr})::text, ',')`;
  const separator = opts.separator ?? ',';
  if (!SAFE_SEPARATOR.test(separator)) {
    throw new Error(`dialect: unsafe groupConcat separator ${separator}`);
  }
  return sql`string_agg((${expr})::text, ${sql.raw(`'${separator}'`)})`;
}

/**
 * The smaller of two values, compared by the database collation (byte order under both
 * open locale choices). NULL when either is NULL, as SQLite's scalar `min(a, b)` was:
 * Postgres `LEAST` skips NULLs, so the NULL rule is kept by hand.
 */
export function scalarMin(a: unknown, b: unknown): SQL {
  const x = typed(a);
  const y = typed(b);
  return sql`(CASE WHEN ${x} IS NULL OR ${y} IS NULL THEN NULL ELSE least(${x}, ${y}) END)`;
}

/** The larger of two values. Same NULL rule as {@link scalarMin}. */
export function scalarMax(a: unknown, b: unknown): SQL {
  const x = typed(a);
  const y = typed(b);
  return sql`(CASE WHEN ${x} IS NULL OR ${y} IS NULL THEN NULL ELSE greatest(${x}, ${y}) END)`;
}

/**
 * A fresh v4 uuid per row, built in SQL, for set-based `INSERT … SELECT`s: a bound
 * `crypto.randomUUID()` would repeat across the rows of one statement.
 */
export function randomUuidV4(): SQL {
  return sql`gen_random_uuid()::text`;
}

/*
 * Boolean columns are `boolean`. Partial indexes on `page_views` say `"is_operator" =
 * true` and `"is_bot" = true …`, and the reads spell their tests the same way.
 */

/** `expr = true`: a boolean column is true. NULL is not true. */
export function isTrue(expr: unknown): SQL {
  return sql`${expr} = true`;
}

/** `expr = false`: a boolean column is false. NULL is not false. */
export function isFalse(expr: unknown): SQL {
  return sql`${expr} = false`;
}

/** `expr IS NOT TRUE`: a boolean column is false or NULL. */
export function isNotTrue(expr: unknown): SQL {
  return sql`${expr} IS NOT TRUE`;
}

// ─── AECI-2611: JSON array walks for the legal retention prune ──────────────

/**
 * One row per element of the JSON array at `path` of `doc`, in a `value` column of type
 * `text`. No rows when the path is absent. The two-argument form of {@link jsonEach}.
 */
export function jsonEachAt(document: unknown, path: JsonPath): SQL {
  return sql`jsonb_array_elements_text(${jsonAt(document, path)})`;
}

/**
 * The element count of the JSON array at `path`: 0 for a value that is not an array,
 * NULL when `doc` is NULL or the path is absent, as SQLite's `json_array_length` gave.
 */
export function jsonArrayLength(document: unknown, path?: JsonPath): SQL {
  const v = jsonAt(document, path);
  return sql`(CASE WHEN ${v} IS NULL THEN NULL WHEN jsonb_typeof(${v}) = 'array' THEN jsonb_array_length(${v}) ELSE 0 END)`;
}

// ─── AECI-2613: SQL text for the ops scripts ────────────────────────────────

/** `strpos(haystack, needle) > 0`: `needle` occurs in `haystack`, case-sensitive, with
 *  no pattern characters. */
export function containsText(haystack: unknown, needle: unknown): SQL {
  return sql`strpos(${typed(haystack)}, ${typed(needle)}) > 0`;
}

const SQL_TEXT_DIALECT = new PgDialect();

/**
 * A fragment rendered as SQL text, for the ops scripts that build SQL as strings
 * (`lib/metrics-backfill.ts`, `lib/rename-slug.ts`, `lib/traffic-shadow.ts`). Those
 * scripts write every value in as a quoted literal already, so they pass operands as
 * `sql.raw(…)`. A bound value has no place in that text, so one throws rather than
 * leaving a `$1` behind.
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
// App code that only needs the list of tables reads it from the Drizzle schema
// (`./schema-tables`), not from the database. These builders are for the reads that must
// ask the live database: the ops CLIs probe a tier that may not have reached a migration
// yet, and the admin System page estimates two big tables' row counts.

const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function identifier(name: string): string {
  if (!SAFE_IDENTIFIER.test(name)) throw new Error(`dialect: unsafe identifier ${name}`);
  return name;
}

/**
 * A cheap row-count estimate for one table, as a scalar SQL expression: the planner's
 * `pg_class.reltuples` as of the last `ANALYZE` or autovacuum. Neither an upper nor a
 * lower bound. Never NULL: a table never analyzed (`reltuples` -1) or missing reads 0.
 */
export function tableRowEstimate(table: string): SQL {
  return sql`coalesce((SELECT greatest(reltuples, 0)::bigint FROM pg_class WHERE oid = to_regclass(${sql.raw(`'${identifier(table)}'`)})), 0)`;
}

/** SQL text for a CLI: one row with a `name` column when `table` exists, none when not. */
export function tableExistsQuery(table: string): string {
  return `SELECT table_name AS "name" FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '${identifier(table)}';`;
}

/**
 * SQL text for a CLI: one row with an `sql` column when `table` exists, none when it does
 * not. Postgres keeps no `CREATE TABLE` text, so `sql` holds the table's column names,
 * space-separated, quoted as DDL quotes them. A caller that tests the text for a column
 * name still works. Prefer {@link columnExistsQuery}.
 */
export function tableDdlQuery(table: string): string {
  return `SELECT string_agg('"' || column_name || '"', ' ' ORDER BY ordinal_position) AS "sql" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${identifier(table)}' HAVING count(*) > 0;`;
}

/** SQL text for a CLI: one row with a `name` column when `table` has `column`. */
export function columnExistsQuery(table: string, column: string): string {
  return `SELECT column_name AS "name" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${identifier(table)}' AND column_name = '${identifier(column)}';`;
}

// ─── AECI-2612: SQL text with values inlined, and instants ──────────────────

/**
 * One statement as Postgres text, every bound value written in as a literal, for the
 * retract CLIs that hand their plan to a tool that takes text and no parameters. Drizzle's
 * own inliner does the quoting: a string doubles its single quotes, a number is written as
 * is. Pass no `null` and no boolean: write `NULL`, `true` or `false` in the SQL itself.
 * {@link sqlText} is the strict twin for callers that bind nothing.
 */
export function renderSqlText(query: SQLWrapper): string {
  return SQL_TEXT_DIALECT.sqlToQuery(query.getSQL().inlineParams()).sql;
}

/**
 * An ISO timestamp as a number that orders by instant (epoch seconds). NULL when the text
 * does not parse, so a caller can treat an unparseable value on its own terms.
 */
export function timestampInstant(expr: unknown): SQL {
  return sql`extract(epoch from ${safeTimestamp(expr)})`;
}

/**
 * The database clock, in the stored format `YYYY-MM-DDTHH:MM:SS.sssZ`. The statement's own
 * time (`clock_timestamp()`), not the transaction start and not the caller's clock.
 */
export function isoTimestampNow(): SQL {
  return isoText(sql`clock_timestamp()`);
}
