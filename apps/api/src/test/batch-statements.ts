/**
 * Read the SQL a `runBatch` sends, in order (AECI-2627).
 *
 * On D1 a spec spied on `db.batch` and read each statement's `toSQL()`. On Postgres the
 * batch is a transaction on one connection, so these helpers listen to that connection
 * (`TestDb.onStatement`) for as long as the batch holds it. A batch attempt yields the
 * statements between `BEGIN` and `COMMIT` or `ROLLBACK`, without those three. A
 * `ChangeCountGuard` runs no SQL, so it is not in the list. Only the SQL text is kept: a
 * bound parameter, such as an abort token that is not written inline, is not in it.
 */

import type { DbFactory } from '../lib/handler-utils';
import type { TestDb } from './d1';
import { wrappedFactory } from './racing-factory';

const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i;

/** Run `run` (a batch attempt) and push the SQL of each statement it sends to `into`. */
export async function recordStatements<T>(
  t: TestDb,
  into: string[],
  run: () => Promise<T>,
): Promise<T> {
  const stop = t.onStatement((sql) => {
    if (!TRANSACTION_CONTROL.test(sql)) into.push(sql);
  });
  try {
    return await run();
  } finally {
    stop();
  }
}

export interface BatchRecorder {
  /** Inject as the handler's or the ingest's `dbFor`. */
  factory: DbFactory;
  /** The SQL of each batch attempt this factory ran, oldest first. */
  batches: string[][];
}

/** A factory over `t` whose batches record the SQL they run, one list per attempt. */
export function batchRecordingFactory(t: TestDb, base: DbFactory = t.factory): BatchRecorder {
  const batches: string[][] = [];
  const factory = wrappedFactory(base, (_attempt, run) => {
    const statements: string[] = [];
    batches.push(statements);
    return recordStatements(t, statements, run);
  });
  return { factory, batches };
}

/** True when `marker` is `error` or on its `cause` chain. */
function causedBy(error: unknown, marker: Error): boolean {
  const seen = new Set<unknown>();
  for (let e = error; e && typeof e === 'object' && !seen.has(e); ) {
    if (e === marker) return true;
    seen.add(e);
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * A factory whose first batch led by a statement matching `leader` runs `race` just
 * before it: the window between a plan's reads and its commit, when the plan also
 * reads in batches of its own. D1 specs picked that batch by its first statement's
 * `toSQL()`. Here the batch starts, and the leading statement is refused before it
 * runs, so the transaction rolls back having changed nothing. Then `race` commits and
 * the batch runs again from the top, as a serialization retry would. Every other batch
 * runs untouched. `fired()` tells the spec the race ran.
 */
export function raceBeforeBatchLedBy(
  t: TestDb,
  leader: RegExp,
  race: () => Promise<void>,
  base: DbFactory = t.factory,
): { factory: DbFactory; fired(): boolean } {
  let fired = false;
  const factory = wrappedFactory(base, async (_attempt, run) => {
    if (fired) return run();
    const marker = new Error('raceBeforeBatchLedBy: hold this batch for the race');
    let first: string | null = null;
    const stop = t.onStatement((sql) => {
      if (first !== null || TRANSACTION_CONTROL.test(sql)) return;
      first = sql;
      if (leader.test(sql)) throw marker;
    });
    try {
      return await run();
    } catch (error) {
      if (!causedBy(error, marker)) throw error;
    } finally {
      stop();
    }
    fired = true;
    await race();
    return run();
  });
  return { factory, fired: () => fired };
}
