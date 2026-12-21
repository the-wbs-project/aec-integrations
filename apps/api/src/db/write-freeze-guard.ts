/**
 * The write freeze in the database client (AECI-2618, ADR 0065 §2.5 item 3).
 *
 * `getDb` hands Drizzle this wrapper around the D1 binding (or its Sessions API session).
 * Before a write statement runs, alone or in a batch, it asks the freeze check, which throws
 * `WriteFrozenError` (503 `WRITE_FROZEN`) on a frozen tier. So `runBatch`
 * (`db/batch.ts`) and every Drizzle insert, update and delete refuse during a freeze, wherever
 * they run: a GET route (the activity middleware, the `GET /api/account` profile re-create),
 * a `waitUntil`, a cron, a queue consumer or the promote Workflow. All of them reach D1
 * through `getDb`, which is the only place the app builds a Drizzle client over `env.DB`.
 *
 * Why the binding and not middleware: a flag set by request middleware would not reach crons,
 * queue consumers or the Workflow, which have no request, and would need threading through
 * about 250 batch sites. The binding is the one seam every path shares. On Postgres the same
 * check moves into the `pg` client (AECI-2621).
 *
 * A read never asks. A statement is a write unless its text starts with `select`, `pragma`,
 * `explain` or `values`, or is a `with` whose main statement is a `select`. Unknown text
 * counts as a write, so the guard errs toward refusing.
 *
 * The in-memory test harness (`test/d1.ts`) builds its Drizzle client over better-sqlite3
 * without `getDb`, so handler specs never meet this guard. `write-freeze-guard.spec.ts`
 * and `client.spec.ts` test it directly.
 */

/** Runs before a write. Throws, rejects, or returns `undefined` to go ahead at once. */
export type WriteCheck = () => Promise<void> | undefined;

type Binding = Pick<D1DatabaseSession, 'prepare' | 'batch'>;

const READ_LEAD = /^\s*(?:select|pragma|explain|values)\b/i;
const WITH_LEAD = /^\s*with\b/i;
// A data-modifying statement after a CTE list: `...) insert`, `...) update`, and so on.
const WITH_WRITE = /\)\s*(?:insert|update|delete|replace)\b/i;

/** Does this SQL change data? Unknown text counts as a write. */
export function isWriteSql(sql: string): boolean {
  if (READ_LEAD.test(sql)) return false;
  if (WITH_LEAD.test(sql)) return WITH_WRITE.test(sql);
  return true;
}

/** Each wrapper's real statement (which a native `batch()` needs) and its text. */
const natives = new WeakMap<D1PreparedStatement, { native: D1PreparedStatement; sql: string }>();

/** Run `check` first when `write`, then `run`. A thrown check becomes a rejection. */
function gated<T>(write: boolean, check: WriteCheck, run: () => Promise<T>): Promise<T> {
  if (!write) return run();
  let pending: Promise<void> | undefined;
  try {
    pending = check();
  } catch (error) {
    return Promise.reject(error);
  }
  return pending ? pending.then(run) : run();
}

function wrapStatement(
  statement: D1PreparedStatement,
  sql: string,
  check: WriteCheck,
): D1PreparedStatement {
  const write = isWriteSql(sql);
  const wrapped = {
    bind: (...values: unknown[]) => wrapStatement(statement.bind(...values), sql, check),
    first: (...args: [string?]) =>
      gated(write, check, () => statement.first(...(args as [string]))),
    run: () => gated(write, check, () => statement.run()),
    all: () => gated(write, check, () => statement.all()),
    raw: (...args: [{ columnNames: true }?]) =>
      gated(write, check, () => statement.raw(...(args as [{ columnNames: true }]))),
  } as unknown as D1PreparedStatement;
  natives.set(wrapped, { native: statement, sql });
  return wrapped;
}

/**
 * Wrap a D1 binding or session so a write asks `check` first. Exposes only `prepare` and
 * `batch`, the two calls Drizzle makes (see the header of `client.ts`).
 */
export function guardWrites(binding: Binding, check: WriteCheck): Binding {
  return {
    prepare: (sql) => wrapStatement(binding.prepare(sql), sql, check),
    batch: <T = unknown>(statements: D1PreparedStatement[]) => {
      const known = statements.map((s) => natives.get(s));
      // A statement this guard did not prepare has no known text, so it counts as a write.
      const write = known.some((k) => k === undefined || isWriteSql(k.sql));
      const unwrapped = statements.map((s, i) => known[i]?.native ?? s);
      return gated(write, check, () => binding.batch<T>(unwrapped));
    },
  };
}
