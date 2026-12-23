/**
 * The one place the API runs an atomic batch (AECI-2602, AECI-2621, ADR 0065 §2.3).
 *
 * `runBatch(db, stmts)` runs its statements in order inside ONE SERIALIZABLE
 * transaction on the invocation's connection, and returns each statement's result by
 * index. All commit or none do. Every write path calls it, so about 150 call sites did
 * not change when the store moved from D1 (where it passed through to `db.batch`) to
 * Postgres.
 *
 * SERIALIZABLE, with retry. D1 ran one write at a time, so check-then-write guards such
 * as the live-license check and the ADR 0035 twin guard were safe for free. On Postgres
 * they are safe only under SERIALIZABLE. A serialization failure (SQLSTATE 40001) or a
 * deadlock (40P01) rolls the transaction back, and `runBatch` runs the whole batch again,
 * up to {@link MAX_BATCH_RETRIES} more times. Statements are Drizzle query builders, which
 * build their SQL again each time they are awaited, so a retry re-reads.
 *
 * Isolation from the rest of the invocation. The batch holds the connection alone
 * (`AppPgClient.exclusive`): a statement issued elsewhere on the same client while the
 * transaction is open, from a `Promise.all` sibling or a `waitUntil`, waits until it
 * ends. After any error the transaction is rolled back and the client still works.
 *
 * Write freeze (AECI-2618): every write statement in the batch asks the freeze check
 * first (`db/write-freeze-guard.ts`), so on a frozen tier a batch holding a write rejects
 * with `WriteFrozenError` (503 `WRITE_FROZEN`) and rolls back. A batch of reads runs.
 *
 * Invariants every caller keeps (ADR 0021, ADR 0022):
 * - A domain write and its `audit_log` row go in the same `runBatch` call.
 * - The promote Workflow's `promote_jobs` ledger insert stays the first statement.
 */

import { SQL, sql, StringChunk } from 'drizzle-orm';

import type { Db } from './client';

/** Retries after the first attempt, on 40001 or 40P01 (ADR 0065 §2.3 item 2). */
export const MAX_BATCH_RETRIES = 3;

const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

/**
 * A statement placed after a write that aborts the batch unless that write changed a
 * given number of rows. Built by {@link abortIfNoChange} and
 * {@link abortIfChangeCountIsNot}. `runBatch` checks it against the previous result.
 */
export class ChangeCountGuard {
  constructor(
    readonly token: string,
    readonly accepts: (changed: number) => boolean,
  ) {}
}

/** A single statement in a `runBatch([...])`: a Drizzle query builder, or a guard. */
export type BatchStmt = PromiseLike<unknown> | ChangeCountGuard;

/** Non-empty tuple shape `runBatch` expects; cast a `BatchStmt[]` to this. */
export type BatchTuple = [BatchStmt, ...BatchStmt[]];

/** The result of one statement. A guard yields `[]`, like a guard SELECT that passed. */
export type BatchStmtResult<S> = S extends ChangeCountGuard ? never[] : Awaited<S>;

/** The results of a batch, by index. */
export type BatchResponse<T extends readonly unknown[]> = {
  -readonly [K in keyof T]: BatchStmtResult<T[K]>;
};

/** The part of a Drizzle database `runBatch` needs: its `AppPgClient`. */
export type BatchRunner = Pick<Db, '$client'>;

/** True when the error is a serialization failure or a deadlock, anywhere on its chain. */
export function isSerializationFailure(error: unknown): boolean {
  return sqlstates(error).some((code) => RETRYABLE_SQLSTATES.has(code));
}

/** Every SQLSTATE on the error's `cause` chain, outermost first. */
function sqlstates(error: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') out.push(code);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
}

/** How many rows a statement result says it changed. */
function changedRows(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  const rowCount = (result as { rowCount?: unknown } | null | undefined)?.rowCount;
  return typeof rowCount === 'number' ? rowCount : 0;
}

/**
 * Run `stmts` as one atomic unit and return each statement's result by index.
 * All commit or none do.
 */
export async function runBatch<T extends Readonly<[BatchStmt, ...BatchStmt[]]>>(
  db: BatchRunner,
  stmts: T,
): Promise<BatchResponse<T>> {
  const client = db.$client;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.exclusive(async () => {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        try {
          const results: unknown[] = [];
          for (const stmt of stmts) {
            if (stmt instanceof ChangeCountGuard) {
              if (!stmt.accepts(changedRows(results[results.length - 1]))) {
                throw new BatchAbortError(stmt.token);
              }
              results.push([]);
            } else {
              results.push(await stmt);
            }
          }
          await client.query('COMMIT');
          return results as BatchResponse<T>;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
    } catch (error) {
      if (attempt < MAX_BATCH_RETRIES && isSerializationFailure(error)) continue;
      throw error;
    }
  }
}

// ─── Abort helpers (AECI-2604, AECI-2621, ADR 0065 §2.3 item 3) ──────────────
//
// A batch guard is a statement that aborts the whole batch when a condition holds: a row
// changed under the write, a row is gone, a cap is reached. On Postgres the abort is a
// call to `aeci_abort(token)`, a VOLATILE plpgsql function the baseline migration
// creates. It raises SQLSTATE `AE001` with the token as its message, the statement fails,
// and `runBatch` rolls the transaction back. Every guard in the API is built here and
// every abort is detected here.

/** The SQLSTATE `aeci_abort` raises. */
export const ABORT_SQLSTATE = 'AE001';

/** What a failed {@link ChangeCountGuard} throws: the same shape as `aeci_abort`'s error. */
export class BatchAbortError extends Error {
  readonly code = ABORT_SQLSTATE;
  constructor(token: string) {
    super(token);
    this.name = 'BatchAbortError';
  }
}

/**
 * A one-row FROM source for a guard. A guard must evaluate its CASE exactly once
 * whatever state the guarded row is in, including when that row is gone, which a
 * `FROM <table> WHERE id = ?` source cannot promise (AECI-1005 review). Postgres 16 and
 * later accept a FROM subquery without an alias.
 */
export const ONE_ROW = sql`(SELECT 1)`;

/**
 * How a guard writes its token. By default the token is a bound parameter:
 * `aeci_abort($1)`. With `inline` it sits in the SQL text: `aeci_abort('token')`.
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
 * several lines or a guard read FROM a table. Its type is `text`.
 */
export function abortExpr(token: string, opts: AbortOptions = {}): SQL {
  return opts.inline
    ? sql.raw(`aeci_abort('${inlineToken(token)}')`)
    : sql`aeci_abort(${token}::text)`;
}

/** {@link abortExpr} as plain SQL text, for the scripts that build SQL as strings. The
 *  token is always inline. */
export function abortExprText(token: string): string {
  return `aeci_abort('${inlineToken(token)}')`;
}

/**
 * `CASE WHEN <condition> THEN <abort> END`: a guard column that aborts when `condition`
 * holds and is NULL otherwise.
 *
 * Write `condition` as the exact text that sat between `CASE WHEN` and `THEN`. Its
 * top-level chunks become the CASE's own: in a single-table select Drizzle writes a
 * column that is a top-level chunk of a select field without its table name, and one
 * inside a nested `SQL` with it. So `sql\`NOT ${current}\`` stays `sql\`NOT ${current}\``,
 * and a condition built elsewhere goes in as `sql\`${condition}\``, never as bare
 * `condition`.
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
 * changed no row. Place it IMMEDIATELY after the guarded `UPDATE` or `DELETE`.
 * `runBatch` reads that statement's row count, so no SQL runs for it. `opts` is kept
 * for the call sites' sake and changes nothing.
 */
export function abortIfNoChange(_db: Db, token: string, _opts: AbortOptions = {}) {
  return new ChangeCountGuard(token, (changed) => changed !== 0);
}

/**
 * A batch statement that aborts the whole batch unless the statement just before it
 * changed exactly `expected` rows. Place it immediately after that statement, as with
 * {@link abortIfNoChange}.
 */
export function abortIfChangeCountIsNot(
  _db: Db,
  expected: number,
  token: string,
  _opts: AbortOptions = {},
) {
  return new ChangeCountGuard(token, (changed) => changed === expected);
}

/**
 * True when a batch failed because a guard aborted it.
 *
 * Walks the `cause` chain, because Drizzle wraps the `pg` error. A level matches when
 * its SQLSTATE is `AE001`, whatever its token, or when its message contains one of
 * `token`. That is the D1 rule kept as it was: D1 never echoed the token, so every
 * detector matched every guard's abort, and some detectors pass a token that differs
 * from the guard's (the seat detectors, for one). Postgres does echo the token, so a
 * stricter match is possible later, detector by detector. `error` may also be a string,
 * such as the output of an ops script: it matches when it names `AE001` or a token.
 */
export function isAbortError(error: unknown, token?: string | readonly string[]): boolean {
  const tokens = token === undefined ? [] : typeof token === 'string' ? [token] : token;
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'string') {
      const text = current;
      return text.includes(ABORT_SQLSTATE) || tokens.some((t) => text.includes(t));
    }
    const { code, message } = current as { code?: unknown; message?: unknown };
    if (code === ABORT_SQLSTATE) return true;
    const text = String(message ?? '');
    if (tokens.some((t) => text.includes(t))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
