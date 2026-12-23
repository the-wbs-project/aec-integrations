/**
 * The one database error classifier (AECI-2607, ADR 0065 §2.3 item 4).
 *
 * Write paths catch a failed `runBatch` and ask one question: did a unique key, a
 * foreign key, a CHECK or a NOT NULL refuse it? Before this module about 40 matchers
 * in 28 files answered that by reading SQLite's error text. Postgres reports a SQLSTATE
 * code and a constraint name instead, so every caller now asks here, and only this file
 * reads engine text. `scripts/check-sqlite-only-sql.mjs` fails a `constraint failed`
 * literal anywhere else.
 *
 * How it reads an error. It walks the `cause` chain, the way the old matchers did,
 * because D1, Drizzle and the test harness wrap the engine error at different depths.
 * Each link is read on its own:
 *
 * - **D1 and the SQLite test harness:** the message text. SQLite writes
 *   `UNIQUE constraint failed: <table>.<column>[, <table>.<column>…]`,
 *   `UNIQUE constraint failed: index '<name>'` (an expression index),
 *   `FOREIGN KEY constraint failed`, `CHECK constraint failed: <name>` and
 *   `NOT NULL constraint failed: <table>.<column>`. D1 wraps the same text as
 *   `D1_ERROR: <text>: SQLITE_CONSTRAINT (extended: …)`, with the bare text one link down.
 *   `errors.d1.spec.ts` checks every kind against a real local D1 binding (AECI-2651).
 * - **Postgres (AECI-2621):** the SQLSTATE seam in {@link readLink}. Not built yet.
 *
 * The SQLite text must START the message, after any `WORD:` prefixes such as `D1_ERROR:`
 * or `Error:`. A Drizzle `Failed query: … params: …` wrapper therefore never matches on
 * its own, so a request value that happens to read "UNIQUE constraint failed" cannot pass
 * for a conflict. The real error sits one link down the chain and is read there.
 *
 * The abort sentinels (`json()` over a bad token, "malformed JSON") are not constraint
 * failures and are not read here (AECI-2606).
 */

/** Which constraint refused the write. */
export type ConstraintKind = 'unique' | 'foreign_key' | 'check' | 'not_null';

/** One constraint failure, in the same shape from either engine. */
export interface ConstraintViolation {
  readonly kind: ConstraintKind;
  /** `table.column` entries the engine named. Empty when it named none (a SQLite FK). */
  readonly columns: readonly string[];
  /** The index or constraint name, when the engine named one. */
  readonly constraint: string | null;
  /** The table, when the engine named one apart from `columns` (Postgres does). */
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

/** True when a foreign key refused the write. SQLite names no column for these. */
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

/** One link of the chain. Reads the message, or the value itself when it has none. */
function readLink(link: unknown): ConstraintViolation | null {
  // AECI-2621, the Postgres seam. Read the SQLSTATE here, before the text: `link.code`
  // 23505 (unique, with `link.constraint` and `link.table`), 23503 (foreign key), 23514
  // (check) or 23502 (not null, with `link.table` and `link.column`), returned in the
  // same shape. Duck-type the `pg` error: lint bans importing `pg` until ADR 0065 is
  // Accepted.
  const text = String((link as { message?: unknown }).message ?? link);
  return fromSqliteText(text);
}

/**
 * The SQLite text, at the start of the message after any `WORD:` prefixes. The detail
 * runs to the end of the first line, less D1's `: SQLITE_…` suffix.
 */
const SQLITE_CONSTRAINT_TEXT =
  /^(?:[A-Za-z_]\w*:\s*)*(UNIQUE|FOREIGN KEY|CHECK|NOT NULL) constraint failed(?::[ \t]*([^\n]*))?/i;

const KIND_BY_WORDS: Readonly<Record<string, ConstraintKind>> = {
  unique: 'unique',
  'foreign key': 'foreign_key',
  check: 'check',
  'not null': 'not_null',
};

function fromSqliteText(text: string): ConstraintViolation | null {
  const m = text.match(SQLITE_CONSTRAINT_TEXT);
  if (!m) return null;
  const kind = KIND_BY_WORDS[m[1]!.toLowerCase()]!;
  // D1 appends `: SQLITE_CONSTRAINT…`, and a nameless failure reads as that suffix alone.
  const detail = (m[2] ?? '').replace(/(?:^|:\s*)SQLITE_\w+.*$/, '').trim();
  if (kind === 'foreign_key' || detail === '') {
    return { kind, columns: [], constraint: null, table: null };
  }
  if (kind === 'check') return { kind, columns: [], constraint: detail, table: null };
  const index = detail.match(/^index '([^']+)'$/i);
  if (index) return { kind, columns: [], constraint: index[1]!, table: null };
  const columns = detail
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  return { kind, columns, constraint: null, table: null };
}
