/**
 * A spy on `runBatch` for specs that count batches or their statements (AECI-2625).
 *
 * On D1 a spec spied on `t.db.batch`, which `runBatch` called with the statement list.
 * On Postgres `runBatch` runs its own transaction and calls no `batch`, so the spy goes
 * on `runBatch` itself. Mock the module once at the top of the spec:
 *
 *   vi.mock('../db/batch', async (importOriginal) =>
 *     (await import('../test/batch-spy')).spiedBatchModule(await importOriginal()),
 *   );
 *
 * then call `batchSpy()` in a test. It clears earlier calls and returns the spy:
 * `spy.mock.calls[0]![1]` is the first batch's statement list. The real `runBatch`
 * still runs.
 *
 * To run something between a handler's read and its batch, wrap the client instead:
 * `racingFactory` (`test/racing-factory.ts`), or a spy on `t.db.$client.exclusive`.
 */

import { vi, type Mock } from 'vitest';

import type * as BatchModule from '../db/batch';

type RunBatch = typeof BatchModule.runBatch;

/** The real `db/batch` module with `runBatch` wrapped in a spy. For `vi.mock`. */
export function spiedBatchModule(actual: typeof BatchModule): typeof BatchModule {
  return { ...actual, runBatch: vi.fn(actual.runBatch) as unknown as RunBatch };
}

/**
 * The `runBatch` spy, with its calls cleared. `runBatch` is the import from
 * `../db/batch` in a spec that mocked it with {@link spiedBatchModule}.
 */
export function batchSpy(runBatch: RunBatch): Mock<(...args: Parameters<RunBatch>) => unknown> {
  const spy = vi.mocked(runBatch) as unknown as Mock<(...args: Parameters<RunBatch>) => unknown>;
  spy.mockClear();
  return spy;
}

/**
 * The SQL of each statement in one batch, for specs that read a batch's shape. A change
 * guard (`abortIfNoChange`, `abortIfChangeCountIsNot`) runs no SQL on Postgres: it checks
 * the previous statement's row count in `runBatch`. It reads as `changes() guard: <token>`,
 * the check the SQLite guard's `changes()` subquery made.
 */
export function batchSql(stmts: readonly unknown[]): string[] {
  // Duck-typed, not `instanceof`: this file must not import `db/batch` by value, since a
  // spec's `vi.mock` of that module loads this file from inside the mock factory.
  return stmts.map((stmt) => {
    const guard = stmt as Partial<BatchModule.ChangeCountGuard>;
    return typeof guard.accepts === 'function'
      ? `changes() guard: ${guard.token}`
      : (stmt as { toSQL(): { sql: string } }).toSQL().sql;
  });
}

/** Every batch the spy saw, as {@link batchSql}. */
export function batchesSql(spy: { mock: { calls: readonly (readonly unknown[])[] } }): string[][] {
  return spy.mock.calls.map((call) => batchSql(call[1] as readonly unknown[]));
}
