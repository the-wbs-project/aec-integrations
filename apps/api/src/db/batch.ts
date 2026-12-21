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

import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';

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
