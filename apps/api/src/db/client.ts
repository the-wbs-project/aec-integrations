// The database client (ADR 0065 §2.1, §2.5, AECI-2620). Postgres through a Hyperdrive
// binding, with Drizzle's `node-postgres` driver over `pg`, the same driver the test
// harness uses.
//
// One connection per invocation. `getDb(env)` returns a Drizzle client over an
// `AppPgClient`, which wraps ONE `pg.Client`. The client is cached on the invocation
// (`withDbInvocation`, an AsyncLocalStorage scope that every entry point opens: fetch,
// scheduled, queue and each Workflow step), connected lazily on its first statement,
// and closed after the invocation's `waitUntil` work has settled. There is no pool and
// no client at module scope: Hyperdrive pools on its side, and a Worker may not share
// I/O objects across requests.
//
// The connection wrapper, its four per-statement jobs (write freeze, query log, read
// retry, batch isolation) and the type parsers live in `./pg-client.ts`.
//
// The Sessions API (read replicas, `x-d1-bookmark`) went with D1. An inbound
// `x-d1-bookmark` header is accepted and ignored, and the API no longer sends one.

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Env } from '../env';
import { writeFreezeCheck } from '../lib/write-freeze';
import { AppPgClient, drizzleOver, pgClientFor, type DbContext } from './pg-client';

export {
  AppPgClient,
  drizzleOver,
  pgClientFor,
  STATEMENT_TIMEOUT_MS,
  stripNulParams,
  type Db,
  type DbContext,
} from './pg-client';

// ─── The invocation scope ───────────────────────────────────────────────────

interface Invocation {
  clients: Map<string, AppPgClient>;
}

const invocationScope = new AsyncLocalStorage<Invocation>();

/** `ctx.waitUntil` work the scope tracks, so it closes the client after it settles. */
function trackingContext(ctx: ExecutionContext, pending: Set<Promise<unknown>>): ExecutionContext {
  const waitUntil = (promise: Promise<unknown>): void => {
    const tracked = Promise.resolve(promise).catch(() => {});
    pending.add(tracked);
    void tracked.finally(() => pending.delete(tracked));
    ctx.waitUntil(promise);
  };
  return new Proxy(ctx, {
    get(target, prop, receiver) {
      if (prop === 'waitUntil') return waitUntil;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

async function closeAll(inv: Invocation): Promise<void> {
  const clients = [...inv.clients.values()];
  inv.clients.clear();
  await Promise.all(clients.map((c) => c.end()));
}

/**
 * Run one invocation (a request, a cron run, a queue batch, a Workflow step) with its
 * own database scope. `getDb` inside it returns the invocation's one client. With a
 * `ctx`, `fn` receives a context whose `waitUntil` the scope tracks, and the client
 * closes once `fn` and every tracked `waitUntil` have settled. Without one (a Workflow
 * step) it closes when `fn` settles.
 */
export async function withDbInvocation<T>(
  ctx: ExecutionContext | undefined,
  fn: (ctx: ExecutionContext | undefined) => Promise<T>,
): Promise<T> {
  if (invocationScope.getStore()) return fn(ctx);
  const inv: Invocation = { clients: new Map() };
  const pending = new Set<Promise<unknown>>();
  const scopedCtx = ctx ? trackingContext(ctx, pending) : undefined;
  const settleAndClose = async () => {
    // A tracked promise may add more work as it runs, so drain until the set stays empty.
    while (pending.size > 0) await Promise.all([...pending]);
    await closeAll(inv);
  };
  try {
    return await invocationScope.run(inv, () => fn(scopedCtx));
  } finally {
    if (ctx) ctx.waitUntil(settleAndClose());
    else await settleAndClose();
  }
}

let warnedUnscoped = false;

/**
 * The invocation's Drizzle client over the `HYPERDRIVE` binding. Inside
 * `withDbInvocation` every call returns the same client. Outside one (a script, a test
 * that builds the Worker by hand) each call gets its own client, which the runtime
 * closes when the invocation ends.
 */
export function getDb(env: Env): DbContext {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    // Fail loud: a request-path call without the binding is a misconfiguration,
    // not a graceful-degradation case (unlike the optional KV cache).
    throw new Error('Hyperdrive binding `HYPERDRIVE` is not configured (ADR 0065 §2.1)');
  }
  const inv = invocationScope.getStore();
  const make = () => new AppPgClient(() => pgClientFor(connectionString), writeFreezeCheck(env));
  if (!inv) {
    if (!warnedUnscoped) {
      warnedUnscoped = true;
      console.warn({ message: 'getDb called outside withDbInvocation: unscoped client' });
    }
    return { db: drizzleOver(make()) };
  }
  let client = inv.clients.get(connectionString);
  if (!client) {
    client = make();
    inv.clients.set(connectionString, client);
  }
  return { db: drizzleOver(client) };
}
