/**
 * The one place the API runs an atomic batch (AECI-2602, ADR 0065 §2.3).
 *
 * D1 has no interactive transactions, only atomic `db.batch([...])`, and stable Drizzle
 * has no batch call for Postgres. Every write path calls `runBatch` instead of
 * `db.batch`, so the move to Postgres changes this file and not about 150 call sites.
 *
 * On D1 `runBatch` passes straight through to `db.batch`: the same statements, in the
 * same order, with the same results by index. On Postgres (AECI-2621) it becomes one
 * SERIALIZABLE transaction that retries on a serialization failure.
 *
 * Write freeze (AECI-2618): on a frozen tier a batch holding a write rejects with
 * `WriteFrozenError` (503 `WRITE_FROZEN`) before any statement runs. On D1 the refusal
 * comes from the binding wrapper `getDb` installs (`db/write-freeze-guard.ts`), so this
 * function needs no check of its own. On Postgres the `pg` client makes the same check.
 *
 * Invariants every caller keeps (ADR 0021, ADR 0022):
 * - A domain write and its `audit_log` row go in the same `runBatch` call.
 * - The promote Workflow's `promote_jobs` ledger insert stays the first statement.
 */

import { SQL, sql, StringChunk } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';

import type { Db } from './client';

/** A single statement in a `runBatch([...])`. */
export type BatchStmt = BatchItem<'sqlite'>;

/** Non-empty tuple shape `runBatch` expects; cast a `BatchStmt[]` to this. */
export type BatchTuple = [BatchStmt, ...BatchStmt[]];

/** The part of a Drizzle database `runBatch` needs. The test harness shims the same call. */
export interface BatchRunner {
  batch<U extends BatchItem<'sqlite'>, T extends Readonly<[U, ...U[]]>>(
    batch: T,
  ): Promise<BatchResponse<T>>;
}

/**
 * Run `stmts` as one atomic unit and return each statement's result by index.
 * All commit or none do.
 */
export function runBatch<U extends BatchItem<'sqlite'>, T extends Readonly<[U, ...U[]]>>(
  db: BatchRunner,
  stmts: T,
): Promise<BatchResponse<T>> {
  return db.batch(stmts);
}

// ─── Abort helpers (AECI-2604, ADR 0065 §2.3 item 3) ─────────────────────────
//
// A batch guard is a statement that aborts the whole batch when a condition holds:
// a row changed under the write, a row is gone, a cap is reached. D1 has no `RAISE()`
// outside triggers, so on D1 the abort is `json()` over a token that is not JSON. SQLite
// raises "malformed JSON", the statement fails, and D1 rolls the batch back. Every guard
// in the API is built here and every abort is detected here, so the move to Postgres
// changes this section and not about 115 guard sites (AECI-2621).
//
// On D1 every helper emits the same SQL, byte for byte, as the hand-written guard it
// replaced. `batch.spec.ts` pins each shape with `toSQL()`.

/**
 * A one-row FROM source for a guard. A guard must evaluate its CASE exactly once
 * whatever state the guarded row is in, including when that row is gone, which a
 * `FROM <table> WHERE id = ?` source cannot promise (AECI-1005 review).
 */
export const ONE_ROW = sql`(SELECT 1)`;

/**
 * How a guard writes its token. By default the token is a bound parameter:
 * `json(?)`. With `inline` it sits in the SQL text: `json('token')`. Both forms exist
 * because the guards were written both ways, and the helpers keep each guard's SQL
 * unchanged on D1. The engine treats them alike.
 */
export interface AbortOptions {
  readonly inline?: boolean;
}

/** An inline token goes into SQL text, so it may hold no quote or other SQL syntax. */
const INLINE_TOKEN = /^[A-Za-z0-9_.:-]+$/;

function inlineToken(token: string): string {
  if (!INLINE_TOKEN.test(token)) {
    throw new Error(`Abort token "${token}" cannot be written inline in SQL.`);
  }
  return token;
}

/**
 * The SQL expression that aborts the batch when it is evaluated. Put it in the THEN arm
 * of a CASE so it runs only when the guard's condition holds. Use it directly when the
 * guard's SQL has a shape {@link abortIf} does not cover, such as a CASE laid out over
 * several lines or a guard read FROM a table.
 */
export function abortExpr(token: string, opts: AbortOptions = {}): SQL {
  return opts.inline ? sql.raw(`json('${inlineToken(token)}')`) : sql`json(${token})`;
}

/** {@link abortExpr} as plain SQL text, for the scripts that build SQL as strings and
 *  run it through `wrangler d1 execute`. The token is always inline. */
export function abortExprText(token: string): string {
  return `json('${inlineToken(token)}')`;
}

/**
 * `CASE WHEN <condition> THEN <abort> END`: a guard column that aborts when `condition`
 * holds and is NULL otherwise.
 *
 * Write `condition` as the exact text that sat between `CASE WHEN` and `THEN`. Its
 * top-level chunks become the CASE's own, which keeps the SQL byte-identical: in a
 * single-table select Drizzle writes a column that is a top-level chunk of a select
 * field without its table name, and one inside a nested `SQL` with it. So
 * `sql\`NOT ${current}\`` stays `sql\`NOT ${current}\``, and a condition built elsewhere
 * goes in as `sql\`${condition}\``, never as bare `condition`.
 */
export function abortCase(condition: SQL, token: string, opts: AbortOptions = {}): SQL {
  return new SQL([
    new StringChunk('CASE WHEN '),
    ...condition.queryChunks,
    new StringChunk(' THEN '),
    abortExpr(token, opts),
    new StringChunk(' END'),
  ]);
}

/**
 * A batch statement that aborts the whole batch when `condition` holds. It selects FROM
 * {@link ONE_ROW}, so it is evaluated exactly once. Detect the abort with
 * {@link isAbortError}.
 */
export function abortIf(db: Db, condition: SQL, token: string, opts: AbortOptions = {}) {
  return db.select({ guard: abortCase(condition, token, opts) }).from(ONE_ROW);
}

/**
 * A batch statement that aborts the whole batch when the statement just before it
 * changed no row. Place it IMMEDIATELY after the guarded `UPDATE` or `DELETE`: on D1 it
 * reads `changes()`, the row count of the last write on the connection.
 */
export function abortIfNoChange(db: Db, token: string, opts: AbortOptions = {}) {
  return abortIf(db, sql`changes() = 0`, token, opts);
}

/**
 * A batch statement that aborts the whole batch unless the statement just before it
 * changed exactly `expected` rows. Place it immediately after that statement, as with
 * {@link abortIfNoChange}.
 */
export function abortIfChangeCountIsNot(
  db: Db,
  expected: number,
  token: string,
  opts: AbortOptions = {},
) {
  return abortIf(db, sql`changes() <> ${expected}`, token, opts);
}

/** What D1 and SQLite say when a guard's `json()` abort fires. */
const D1_ABORT_MESSAGE = /malformed JSON/i;

/**
 * True when a batch failed because a guard aborted it.
 *
 * Walks the `cause` chain, because D1 wraps the SQLite error. A level matches when its
 * message reads as a guard abort, or contains one of `token`. Without `token`, any
 * guard's abort matches.
 *
 * On D1 the token cannot tell two guards apart: SQLite reports every `json()` abort as
 * "malformed JSON" and never echoes the token. A batch that holds more than one guard
 * must re-read state to say which one fired. `error` may be a string, such as the
 * output of a failed `wrangler d1 execute`.
 */
export function isAbortError(error: unknown, token?: string | readonly string[]): boolean {
  const tokens = token === undefined ? [] : typeof token === 'string' ? [token] : token;
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const text = String((current as { message?: unknown }).message ?? current);
    if (D1_ABORT_MESSAGE.test(text) || tokens.some((t) => text.includes(t))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
