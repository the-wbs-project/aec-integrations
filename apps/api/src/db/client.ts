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
// The wrapper does four jobs on every statement:
// - Write freeze (AECI-2618): a write awaits the freeze check first, which throws
//   `WriteFrozenError` on a frozen tier (`./write-freeze-guard.ts`).
// - Query log: a start and a finish line, and the isolate-wide open-call set the
//   metrics middleware reads (`./query-log.ts`).
// - Read retry: a read-only statement outside a transaction that fails on a transient
//   connection error reconnects and runs once more (`lib/transient-error.ts`). A write
//   is never retried: a lost connection may already have committed it.
// - Batch isolation: while `runBatch` holds the connection for its transaction, a
//   statement from anywhere else on the same client (a `Promise.all` sibling, a
//   `waitUntil`) waits for the transaction to end, so it can never land inside it.
//
// Type parsers: `pg` returns `int8` and `numeric` as strings. About 125 `sql<number>`
// sites (count, sum) expect numbers, so both parse to JS numbers here. `json` and `jsonb`
// stay text: a JSON expression in a raw select reaches JS as a string, as it did on D1,
// and Drizzle's `json`/`jsonb` columns parse that string themselves. Drizzle's session
// falls through to `pg`'s global parser table for every type it does not override, so
// the parsers are set on that table once, when this module loads. That is configuration,
// not a client.
//
// The Sessions API (read replicas, `x-d1-bookmark`) went with D1. An inbound
// `x-d1-bookmark` header is accepted and ignored, and the API no longer sends one.

import { AsyncLocalStorage } from 'node:async_hooks';

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import type { Env } from '../env';
import { isTransientPlatformError } from '../lib/transient-error';
import { writeFreezeCheck } from '../lib/write-freeze';
import { timedQuery } from './query-log';
import { schema } from './schema';
import { gated, isWriteSql, type WriteCheck } from './write-freeze-guard';

const INT8_OID = 20;
const NUMERIC_OID = 1700;
const JSON_OID = 114;
const JSONB_OID = 3802;
pg.types.setTypeParser(INT8_OID, (value: string) => Number(value));
pg.types.setTypeParser(NUMERIC_OID, (value: string) => Number(value));
pg.types.setTypeParser(JSON_OID, (value: string) => value);
pg.types.setTypeParser(JSONB_OID, (value: string) => value);

/**
 * Server-side statement timeout, under Hyperdrive's 60-second query limit, so a runaway
 * statement fails with a Postgres error we can read instead of a dropped connection.
 * Sent as a startup parameter. AECI-2597 must confirm Hyperdrive passes it through.
 */
export const STATEMENT_TIMEOUT_MS = 50_000;

const RETRY_BASE_MS = 100;
const RETRY_JITTER_MS = 150;

/** What Drizzle's `node-postgres` session passes to `client.query`. */
type QueryConfig = {
  text: string;
  values?: unknown[];
  rowMode?: 'array';
  types?: unknown;
  name?: string;
};

/** The scope `runBatch` opens while it holds the connection (see the header). */
const batchScope = new AsyncLocalStorage<symbol>();

/**
 * Remove U+0000 from every string parameter. Postgres rejects it in `text` and `jsonb`,
 * where SQLite stored it. A JSON parameter arrives as a string, so its `\u0000` escape
 * goes too (an escaped backslash before it is left alone). Applied to every statement,
 * so it covers each write path at one seam.
 */
export function stripNulParams(values: unknown[] | undefined): unknown[] | undefined {
  if (!values) return values;
  let out: unknown[] | undefined;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (typeof v !== 'string') continue;
    const clean = stripNul(v);
    if (clean === v) continue;
    out ??= [...values];
    out[i] = clean;
  }
  return out ?? values;
}

const NUL_ESCAPE = /(?<!\\)((?:\\\\)*)\\u0000/g;

function stripNul(value: string): string {
  let out = value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
  if (out.includes('\\u0000')) out = out.replace(NUL_ESCAPE, '$1');
  return out;
}

/**
 * One `pg` connection with the write freeze, the query log, the read retry and the
 * batch lock in front of it. Drizzle sees it as a `pg` client: it calls only `query`.
 */
export class AppPgClient {
  private client: pg.Client | null = null;
  private connecting: Promise<pg.Client> | null = null;
  private owner: symbol | null = null;
  private ownerDone: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly open: () => pg.Client,
    private readonly check: WriteCheck = () => undefined,
  ) {}

  /** Connect on first use. A client that errored or ended is replaced. */
  private async connection(): Promise<pg.Client> {
    if (this.closed) throw new Error('Database client used after its invocation closed it.');
    if (this.client) return this.client;
    if (!this.connecting) {
      const client = this.open();
      this.connecting = timedQuery('connect', '', () => client.connect())
        .then(() => {
          client.on('error', () => {
            // A dropped connection: the next statement reconnects.
            if (this.client === client) this.client = null;
          });
          this.client = client;
          return client;
        })
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  /** Drop the current connection so the next statement opens a fresh one. */
  private discard(): void {
    const client = this.client;
    this.client = null;
    client?.end().catch(() => {});
  }

  /** True while the caller runs inside the batch that holds the connection. */
  private ownsBatch(): boolean {
    return this.owner !== null && batchScope.getStore() === this.owner;
  }

  /** Wait until no batch holds the connection, unless the caller is that batch. */
  private async waitForBatch(): Promise<void> {
    while (this.owner !== null && batchScope.getStore() !== this.owner) await this.ownerDone;
  }

  /** The `pg` query entry point Drizzle calls. */
  async query(config: QueryConfig | string, values?: unknown[]): Promise<pg.QueryResult> {
    await this.waitForBatch();
    const text = typeof config === 'string' ? config : config.text;
    const write = isWriteSql(text);
    const query: pg.QueryConfig =
      typeof config === 'string'
        ? { text: config, values: stripNulParams(values) }
        : ({ ...config, values: stripNulParams(config.values ?? values) } as pg.QueryConfig);
    const run = async () => {
      const client = await this.connection();
      return timedQuery('query', text, () => client.query(query));
    };
    // Inside a transaction a retry would run outside it, so only a lone read retries.
    if (write || this.ownsBatch()) return gated(write, this.check, run);
    try {
      return await run();
    } catch (error) {
      if (!isTransientPlatformError(error)) throw error;
      console.warn({
        message: 'Retrying database read after a transient error',
        sql: text.slice(0, 160),
        error: error instanceof Error ? error.message : String(error),
      });
      this.discard();
      await new Promise((resolve) =>
        setTimeout(resolve, RETRY_BASE_MS + Math.random() * RETRY_JITTER_MS),
      );
      return run();
    }
  }

  /**
   * Run `fn` holding the connection alone: every other statement on this client waits
   * until `fn` settles. `runBatch` runs its transaction in here. Not re-entrant.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.ownsBatch()) throw new Error('runBatch cannot run inside another runBatch.');
    while (this.owner !== null) await this.ownerDone;
    const token = Symbol('batch');
    let release!: () => void;
    this.owner = token;
    this.ownerDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      return await batchScope.run(token, fn);
    } finally {
      this.owner = null;
      release();
    }
  }

  /** Close the connection. Later statements throw. */
  async end(): Promise<void> {
    this.closed = true;
    const pending = this.connecting;
    const client = this.client ?? (pending ? await pending.catch(() => null) : null);
    this.client = null;
    if (client) await client.end().catch(() => {});
  }
}

export type Db = NodePgDatabase<typeof schema> & { $client: AppPgClient };

export interface DbContext {
  /** The invocation's Drizzle client. */
  db: Db;
}

const drizzleByClient = new WeakMap<AppPgClient, Db>();

/** The Drizzle client over an `AppPgClient`, built once per client. The test harness
 *  uses this too. */
export function drizzleOver(client: AppPgClient): Db {
  let db = drizzleByClient.get(client);
  if (!db) {
    db = drizzle({ client: client as unknown as pg.Client, schema }) as unknown as Db;
    drizzleByClient.set(client, db);
  }
  return db;
}

/** A `pg.Client` for a connection string, with the app's session settings. */
export function pgClientFor(connectionString: string): pg.Client {
  return new pg.Client({ connectionString, statement_timeout: STATEMENT_TIMEOUT_MS });
}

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
