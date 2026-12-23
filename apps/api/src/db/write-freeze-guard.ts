/**
 * The write freeze in the database client (AECI-2618, ADR 0065 §2.5 item 3).
 *
 * The `pg` client `getDb` builds (`./client.ts`) asks {@link isWriteSql} about every
 * statement. Before a write runs, alone or inside a `runBatch` transaction, it awaits the
 * freeze check, which throws `WriteFrozenError` (503 `WRITE_FROZEN`) on a frozen tier.
 * So `runBatch` (`db/batch.ts`) and every Drizzle insert, update and delete refuse during
 * a freeze, wherever they run: a GET route (the activity middleware, the
 * `GET /api/account` profile re-create), a `waitUntil`, a cron, a queue consumer or the
 * promote Workflow. All of them reach the database through `getDb`.
 *
 * Why the client and not middleware: a flag set by request middleware would not reach
 * crons, queue consumers or the Workflow, which have no request, and would need threading
 * through about 250 batch sites. The client is the one seam every path shares. Before the
 * flip the same check wrapped the D1 binding.
 *
 * A read never asks. A statement is a write unless its text starts with `select`, `show`,
 * `explain`, `values`, a transaction-control word, or is a `with` whose main statement is
 * a `select`. Unknown text counts as a write, so the guard errs toward refusing. A
 * `runBatch` transaction holding only reads therefore runs during a freeze.
 */

/** Runs before a write. Throws, rejects, or returns `undefined` to go ahead at once. */
export type WriteCheck = () => Promise<void> | undefined;

const READ_LEAD =
  /^\s*(?:select|show|explain|values|begin|start\s+transaction|commit|rollback|savepoint|release|set\s+(?:local\s+)?(?:transaction|statement_timeout))\b/i;
const WITH_LEAD = /^\s*with\b/i;
// A data-modifying statement after a CTE list: `...) insert`, `...) update`, and so on.
// Postgres also allows a writing CTE (`with x as (delete ... returning ...) select`).
const WITH_WRITE = /(?:\)\s*|\bas\s*\(\s*)(?:insert|update|delete|merge)\b/i;

/** Does this SQL change data? Unknown text counts as a write. */
export function isWriteSql(sql: string): boolean {
  if (READ_LEAD.test(sql)) return false;
  if (WITH_LEAD.test(sql)) return WITH_WRITE.test(sql);
  return true;
}

/** Run `check` first when `write`, then `run`. A thrown check becomes a rejection. */
export function gated<T>(write: boolean, check: WriteCheck, run: () => Promise<T>): Promise<T> {
  if (!write) return run();
  let pending: Promise<void> | undefined;
  try {
    pending = check();
  } catch (error) {
    return Promise.reject(error);
  }
  return pending ? pending.then(run) : run();
}
