/**
 * The one database error classifier (AECI-2607, ADR 0065 §2.3 item 4).
 *
 * Write paths catch a failed `runBatch` and ask one question: did a unique key, a
 * foreign key, a CHECK or a NOT NULL refuse it? Before this module about 40 matchers
 * in 28 files answered that by reading SQLite's error text. Postgres reports a SQLSTATE
 * code and a constraint name instead, so every caller now asks here. Since AECI-2621 it
 * reads the SQLSTATE only. `scripts/check-sqlite-only-sql.mjs` fails any `constraint
 * failed` literal.
 *
 * How it reads an error (AECI-2621). It walks the `cause` chain, because Drizzle wraps
 * the `pg` error (`DrizzleQueryError` with the driver error as its `cause`). Each link is
 * read on its own, by its SQLSTATE, never by its message text: 23505 is a unique key
 * (with `constraint`, `table`, and the key columns from `detail`), 23503 a foreign key,
 * 23514 a CHECK and 23502 a NOT NULL (with `table` and `column`). A request value that
 * happens to read like a constraint message can therefore never pass for a conflict.
 *
 * Constraint names are the ones in the baseline migration. Postgres cuts a name longer
 * than 63 bytes, so the schema names every long one explicitly (AECI-2619).
 *
 * The batch abort (`aeci_abort`, SQLSTATE AE001) is not a constraint failure and is read
 * by `isAbortError` in `db/batch.ts`, not here.
 */

/** Which constraint refused the write. */
export type ConstraintKind = 'unique' | 'foreign_key' | 'check' | 'not_null';

/** One constraint failure, in the same shape from either engine. */
export interface ConstraintViolation {
  readonly kind: ConstraintKind;
  /** `table.column` entries the engine named. Empty when it named none (a foreign key). */
  readonly columns: readonly string[];
  /** The index or constraint name, when the engine named one. */
  readonly constraint: string | null;
  /** The table, when the engine named one. */
  readonly table: string | null;
}

/**
 * A unique-key target: `'table.column'` names one column, a bare name matches the
 * table, or the index or constraint name. An array matches when any entry does.
 */
export type ConstraintTarget = string | readonly string[];

/** Every constraint failure on `error`'s cause chain, outermost first. */
export function constraintViolations(error: unknown): ConstraintViolation[] {
  const found: ConstraintViolation[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const violation = readLink(current);
    if (violation) found.push(violation);
    current = (current as { cause?: unknown }).cause;
  }
  return found;
}

/** The first constraint failure on `error`'s cause chain, or `null`. */
export function constraintViolation(error: unknown): ConstraintViolation | null {
  return constraintViolations(error)[0] ?? null;
}

/**
 * True when a unique key or primary key refused the write. With `target`, only when
 * that key did: `'promote_jobs.job_id'`, `'claims'`, `'review_updates_one_pending_key'`.
 */
export function isUniqueViolation(error: unknown, target?: ConstraintTarget): boolean {
  return constraintViolations(error).some(
    (v) => v.kind === 'unique' && (target === undefined || matchesTarget(v, target)),
  );
}

/** True when a foreign key refused the write. */
export function isForeignKeyViolation(error: unknown): boolean {
  return constraintViolations(error).some((v) => v.kind === 'foreign_key');
}

/**
 * The `table.column` entries of the first unique failure on the chain, or `[]` when
 * there is none. The slug-race checks and their 409 `details.target` read it.
 */
export function uniqueViolationColumns(error: unknown): readonly string[] {
  return constraintViolations(error).find((v) => v.kind === 'unique')?.columns ?? [];
}

function matchesTarget(v: ConstraintViolation, target: ConstraintTarget): boolean {
  const targets: readonly string[] = typeof target === 'string' ? [target] : target;
  return targets.some((t) =>
    t.includes('.')
      ? v.columns.includes(t)
      : v.constraint === t || v.table === t || v.columns.some((c) => c.startsWith(`${t}.`)),
  );
}

/** One link of the chain: a `pg` error, read by its SQLSTATE. */
function readLink(link: unknown): ConstraintViolation | null {
  if (!link || typeof link !== 'object') return null;
  const e = link as PgErrorFields;
  const kind = typeof e.code === 'string' ? KIND_BY_SQLSTATE[e.code] : undefined;
  if (!kind) return null;
  const table = typeof e.table === 'string' ? e.table : null;
  const constraint = typeof e.constraint === 'string' ? e.constraint : null;
  let columns: string[] = [];
  if (kind === 'not_null' && typeof e.column === 'string') {
    columns = table ? [`${table}.${e.column}`] : [e.column];
  } else if (kind === 'unique' && typeof e.detail === 'string') {
    columns = keyColumns(e.detail).map((c) => (table ? `${table}.${c}` : c));
  }
  return { kind, columns, constraint, table };
}

/** The `pg` error fields this module reads. Duck-typed, so no `pg` import is needed. */
interface PgErrorFields {
  code?: unknown;
  constraint?: unknown;
  table?: unknown;
  column?: unknown;
  detail?: unknown;
}

const KIND_BY_SQLSTATE: Readonly<Record<string, ConstraintKind>> = {
  '23505': 'unique',
  '23503': 'foreign_key',
  '23514': 'check',
  '23502': 'not_null',
};

/**
 * The column list of a unique violation's DETAIL, `Key (a, b)=(1, 2) already exists.`
 * An expression key such as `lower(slug)` names no column, so it yields `[]` and the
 * failure is matched by its index name.
 */
function keyColumns(detail: string): string[] {
  const m = detail.match(/^Key \((.*?)\)=\(/s);
  if (!m || m[1]!.includes('(')) return [];
  return m[1]!
    .split(',')
    .map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}
