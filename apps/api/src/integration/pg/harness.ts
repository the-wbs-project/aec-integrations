/**
 * The Postgres integration lane's harness (AECI-2634, ADR 0065 §2.3, §7.1 item 5).
 *
 * Every spec in this folder reaches the database through the PRODUCTION client:
 * `getDb(env)` inside `withDbInvocation`, with a Hyperdrive-shaped
 * `env.HYPERDRIVE.connectionString` that points at the lane's local server. That is the
 * same `AppPgClient`, `runBatch`, type parsers and write-freeze seam the Worker runs. The
 * unit harness (`src/test/d1.ts`) hands specs a shared connection instead, so it cannot
 * prove what this lane proves: two invocations on two real connections, racing.
 *
 * To tell connections apart, each connection string carries an `application_name`. One
 * observer on `pg.Client.prototype.query` reads it, so a spec can log, time, pause or
 * rewrite the statements of one named connection without touching the client under test:
 *
 * - `race(a, b, opts)` runs two invocations at once, each on its own connection, with a
 *   barrier. Each racer pauses at its first matching statement until the other arrives,
 *   so both read before either writes.
 * - `isolation` rewrites `runBatch`'s `BEGIN ISOLATION LEVEL SERIALIZABLE` for one
 *   connection. The race specs use it as a control: the same production statements under
 *   READ COMMITTED break the invariant, which proves the barrier really forces the race.
 *
 * Node only. Never imported by Worker code.
 */

import { readFileSync } from 'node:fs';

import pg from 'pg';
import { inject } from 'vitest';

import { getDb, withDbInvocation, type Db } from '../../db/client';
import type { Env } from '../../env';
import { resetScript } from '../../test/d1';

// ─── The database and the env ───────────────────────────────────────────────

/** The lane's database URL, from the globalSetup. */
export function laneUrl(): string {
  return inject('pgIntegrationUrl');
}

/** Every connection the lane names starts with this, so the observer ignores others. */
const APP_PREFIX = 'aeci_it_';
let sequence = 0;

/** A fresh connection name, unique in this run. */
export function connectionName(label: string): string {
  sequence += 1;
  return `${APP_PREFIX}${label}_${process.pid}_${sequence}`;
}

/** The lane URL with `application_name` set, so the observer can tell it apart. */
export function namedUrl(name: string): string {
  const url = new URL(laneUrl());
  url.searchParams.set('application_name', name);
  return url.toString();
}

/** A Worker env whose only binding is a Hyperdrive-shaped `HYPERDRIVE`. */
export function envFor(name: string = connectionName('main'), extra: Partial<Env> = {}): Env {
  return {
    ENV: 'development',
    HYPERDRIVE: { connectionString: namedUrl(name) } as unknown as Hyperdrive,
    ...extra,
  } as Env;
}

/** Run `fn` as one invocation with the production client, then close the connection. */
export async function withDb<T>(fn: (db: Db) => Promise<T>, env: Env = envFor()): Promise<T> {
  return withDbInvocation(undefined, async () => fn(getDb(env).db));
}

/** Plain SQL on its own short-lived connection. For seeding and reading back only. */
export async function sqlQuery<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: laneUrl() });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** Empty every table: the unit harness's own reset script (children before parents). */
export async function resetDatabase(): Promise<void> {
  await sqlQuery(resetScript());
}

/** Apply a SQL file (a reference seed) on its own connection. */
export async function applySqlFile(path: string): Promise<void> {
  await sqlQuery(readFileSync(path, 'utf8'));
}

// ─── The statement observer ─────────────────────────────────────────────────

/** One statement a named connection ran. */
export interface StatementEvent {
  connection: string;
  sql: string;
  ms: number;
  errorCode?: string;
}

/** What a spec may do to one named connection's statements. */
export interface ConnectionHooks {
  /** Rewrite the SQL text before it is sent. */
  rewrite?(sql: string): string;
  /** Runs before the statement is sent. May wait. */
  before?(sql: string): void | Promise<void>;
  /** Runs after the statement succeeded. May wait. */
  after?(sql: string): void | Promise<void>;
}

const hooks = new Map<string, ConnectionHooks>();
const events: StatementEvent[] = [];

/** Put hooks on one named connection. Returns a remover. */
export function hookConnection(name: string, h: ConnectionHooks): () => void {
  hooks.set(name, h);
  return () => {
    if (hooks.get(name) === h) hooks.delete(name);
  };
}

/** Every statement the named connections ran since the last clear, oldest first. */
export function statements(connection?: string): StatementEvent[] {
  return connection ? events.filter((e) => e.connection === connection) : [...events];
}

export function clearStatements(): void {
  events.length = 0;
}

type QueryArg = string | { text: string; values?: unknown[] };
type QueryFn = (this: pg.Client, ...args: unknown[]) => unknown;

function connectionOf(client: pg.Client): string | undefined {
  return (client as unknown as { connectionParameters?: { application_name?: string } })
    .connectionParameters?.application_name;
}

let installed = false;

/** Observe every statement a lane-named `pg.Client` sends. Installed once per process. */
function installObserver(): void {
  if (installed) return;
  installed = true;
  const original = pg.Client.prototype.query as unknown as QueryFn;
  (pg.Client.prototype as unknown as { query: QueryFn }).query = function observed(
    this: pg.Client,
    ...args: unknown[]
  ): unknown {
    const name = connectionOf(this);
    const first = args[0] as QueryArg | undefined;
    const callback = args.some((a) => typeof a === 'function');
    if (!name?.startsWith(APP_PREFIX) || callback || first === undefined) {
      return original.apply(this, args);
    }
    const h = hooks.get(name);
    const text = typeof first === 'string' ? first : first.text;
    return (async () => {
      const sql = h?.rewrite ? h.rewrite(text) : text;
      const arg: QueryArg = typeof first === 'string' ? sql : { ...first, text: sql };
      await h?.before?.(text);
      const started = performance.now();
      try {
        const result = await (original.call(this, arg, ...args.slice(1)) as Promise<unknown>);
        events.push({ connection: name, sql, ms: performance.now() - started });
        await h?.after?.(text);
        return result;
      } catch (error) {
        const errorCode = (error as { code?: string }).code;
        events.push({ connection: name, sql, ms: performance.now() - started, errorCode });
        throw error;
      }
    })();
  };
}

installObserver();

// ─── Statement predicates ───────────────────────────────────────────────────

export const isBegin = (sql: string): boolean => /^\s*BEGIN\b/i.test(sql);
export const isCommit = (sql: string): boolean => /^\s*COMMIT\b/i.test(sql);
/** A guard statement: it calls `aeci_abort` (`db/batch.ts`). */
export const isGuard = (sql: string): boolean => sql.includes('aeci_abort(');

// ─── The barrier and the race ───────────────────────────────────────────────

/**
 * A barrier for `parties` racers. `arrive` resolves when every party has arrived, or
 * after `timeoutMs`. The timeout is the escape for a racer that is blocked on the
 * other's row lock and so can never arrive. `met` says whether all of them did.
 */
export class Barrier {
  private count = 0;
  private open!: () => void;
  private readonly opened = new Promise<void>((resolve) => {
    this.open = resolve;
  });
  met = false;

  constructor(
    readonly parties: number,
    readonly timeoutMs = 2000,
  ) {}

  async arrive(): Promise<boolean> {
    this.count += 1;
    if (this.count >= this.parties) {
      this.met = true;
      this.open();
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.opened,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return this.met;
  }
}

/** The isolation a control run downgrades `runBatch`'s SERIALIZABLE to. */
export type ControlIsolation = 'READ COMMITTED' | 'REPEATABLE READ';

export interface RaceOptions {
  /** Pause BEFORE the first statement that matches (first attempt only). */
  pauseBefore?: (sql: string) => boolean;
  /** Pause AFTER the first statement that matches (first attempt only). */
  pauseAfter?: (sql: string) => boolean;
  /** Control runs only: replace `runBatch`'s SERIALIZABLE with this level. */
  isolation?: ControlIsolation;
  /** How long a racer waits at the barrier for the other. */
  barrierTimeoutMs?: number;
}

/** What one racer's connection did. */
export interface RacerStats {
  /** Transactions begun: 1 plus the retries. */
  attempts: number;
  /** Statements that failed with 40001 or 40P01. */
  serializationFailures: number;
  /** Statements that failed with the guard abort, `AE001`. */
  guardAborts: number;
  /** Statements that failed with a unique violation, 23505. */
  uniqueViolations: number;
}

function statsOf(connection: string): RacerStats {
  const mine = statements(connection);
  return {
    attempts: mine.filter((e) => isBegin(e.sql)).length,
    serializationFailures: mine.filter((e) => e.errorCode === '40001' || e.errorCode === '40P01')
      .length,
    guardAborts: mine.filter((e) => e.errorCode === 'AE001').length,
    uniqueViolations: mine.filter((e) => e.errorCode === '23505').length,
  };
}

/** A named connection whose first matching statement waits at `barrier`. */
export function racer(
  label: string,
  barrier: Barrier,
  opts: RaceOptions,
): { name: string; env: Env; stats(): RacerStats; dispose(): void } {
  const name = connectionName(label);
  let paused = false;
  const pause = async (sql: string, predicate?: (sql: string) => boolean) => {
    if (paused || !predicate?.(sql)) return;
    paused = true;
    await barrier.arrive();
  };
  const dispose = hookConnection(name, {
    rewrite: opts.isolation
      ? (sql) => sql.replace(/ISOLATION LEVEL SERIALIZABLE/i, `ISOLATION LEVEL ${opts.isolation}`)
      : undefined,
    before: (sql) => pause(sql, opts.pauseBefore),
    after: (sql) => pause(sql, opts.pauseAfter),
  });
  return { name, env: envFor(name), stats: () => statsOf(name), dispose };
}

export interface RaceResult<A, B> {
  a: PromiseSettledResult<A>;
  b: PromiseSettledResult<B>;
  /** Both racers reached the pause point before either went on. */
  barrierMet: boolean;
  statsA: RacerStats;
  statsB: RacerStats;
}

/**
 * Run `a` and `b` at once, each as its own invocation on its own connection, both
 * pausing at the first statement `opts` matches until the other arrives.
 */
export async function race<A, B>(
  a: (env: Env) => Promise<A>,
  b: (env: Env) => Promise<B>,
  opts: RaceOptions,
): Promise<RaceResult<A, B>> {
  const barrier = new Barrier(2, opts.barrierTimeoutMs);
  const ra = racer('a', barrier, opts);
  const rb = racer('b', barrier, opts);
  try {
    const [resultA, resultB] = await Promise.allSettled([
      withDbInvocation(undefined, () => a(ra.env)),
      withDbInvocation(undefined, () => b(rb.env)),
    ]);
    return {
      a: resultA,
      b: resultB,
      barrierMet: barrier.met,
      statsA: ra.stats(),
      statsB: rb.stats(),
    };
  } finally {
    ra.dispose();
    rb.dispose();
  }
}

/** The settled results that fulfilled, and those that rejected. */
export function outcomes(...results: PromiseSettledResult<unknown>[]): {
  fulfilled: number;
  rejected: unknown[];
} {
  return {
    fulfilled: results.filter((r) => r.status === 'fulfilled').length,
    rejected: results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : [])),
  };
}
