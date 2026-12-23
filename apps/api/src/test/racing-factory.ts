/**
 * Race-window factories for route and promote specs (AECI-1111, AECI-2623).
 *
 * A "racing factory" is a `DbFactory` whose `runBatch` runs something first, the way a
 * concurrent request would land between a handler's read and its batch. `runBatch`
 * reaches the connection through `db.$client.exclusive`, so the factory hands each
 * request a db whose `$client` wraps `exclusive` and passes `query` straight through.
 *
 * The wrapper goes on a fresh object per factory call, prototype-linked to the shared
 * test db, so it is visible to exactly one request and never leaks into `t.db`.
 */

import type { AppPgClient } from '../db/client';
import type { DbFactory } from '../lib/handler-utils';

/**
 * A factory whose batches run `wrap` around the real transaction. `attempt` counts
 * batch attempts across every request this factory serves, starting at 1. A
 * serialization retry inside `runBatch` is a new attempt.
 */
export function wrappedFactory(
  base: DbFactory,
  wrap: (attempt: number, run: () => Promise<unknown>) => Promise<unknown>,
): DbFactory {
  let attempt = 0;
  return (env) => {
    const ctx = base(env);
    const real = ctx.db.$client;
    const client = {
      query: real.query.bind(real),
      end: real.end.bind(real),
      exclusive: <T>(fn: () => Promise<T>) => {
        attempt += 1;
        return wrap(attempt, () => real.exclusive(fn)) as Promise<T>;
      },
    } as unknown as AppPgClient;
    const db = Object.create(ctx.db) as typeof ctx.db;
    Object.defineProperty(db, '$client', { value: client });
    return { ...ctx, db };
  };
}

/** A factory whose batches run `before` first, then the real transaction. */
export function racingFactory(
  base: DbFactory,
  before: (attempt: number) => void | Promise<void>,
): DbFactory {
  return wrappedFactory(base, async (attempt, run) => {
    await before(attempt);
    return run();
  });
}

/**
 * `db` with every `runBatch` rejecting with `fail()`, as an outage or a statement limit
 * would. Reads and builders still work. A fresh prototype-linked object, so `db` itself
 * is untouched.
 */
export function withFailingBatches<D extends { $client: AppPgClient }>(
  db: D,
  fail: () => Error,
): D {
  const real = db.$client;
  const client = {
    query: real.query.bind(real),
    end: real.end.bind(real),
    exclusive: () => Promise.reject(fail()),
  } as unknown as AppPgClient;
  const out = Object.create(db) as D;
  Object.defineProperty(out, '$client', { value: client });
  return out;
}
