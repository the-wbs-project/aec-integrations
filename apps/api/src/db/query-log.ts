// Database query timing logs (ADR 0065 §2.5, AECI-2620). The `pg` client `getDb` builds
// (`./client.ts`) logs a start line and a finish line to Workers Logs for each
// statement. A start with no finish, or a long gap between the two, shows a request
// waiting on the database even when SQL itself was fast. The 2026-11-03 D1 stall (API
// requests hung for 85-102 s, then all released within 300 ms) left no record of what
// they were waiting on, which is why this log exists.
//
// Bound values are never logged, only the statement text, cut to MAX_SQL_CHARS.
//
// `openCalls` is isolate-wide on purpose: `metricsMiddleware` reads it from a timer,
// with no handle on the request's client. It holds no request data beyond the
// statement text. A cancelled request can leave a call that never settles, so a
// snapshot drops entries older than STALE_CALL_MS and `beginQuery` caps the set.

import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_SQL_CHARS = 160;
const MAX_OPEN_CALLS = 256;
const STALE_CALL_MS = 5 * 60_000;

/** `query` is one statement. `connect` is the lazy connect before the first one. */
export type DbOperation = 'query' | 'connect';

export interface OpenCall {
  id: number;
  op: DbOperation;
  sql: string;
  startedAt: number;
  /** Writes no start or finish line. See {@link withoutQueryLog}. */
  unlogged?: boolean;
}

const unloggedScope = new AsyncLocalStorage<true>();

/**
 * Run `fn` with no start or finish line for the statements it runs, or the connect they
 * open (AECI-2418). Only `GET /api/health` uses it (`routes/health.ts`): deploy gates and
 * uptime checks poll that probe often, and two lines per poll buried real events. The
 * scope is `fn`'s own async call tree, so a concurrent request's statements stay logged.
 * The statements still join the open-call set, so a probe that hangs still shows in the
 * slow-request snapshot. The statement text is untouched.
 */
export function withoutQueryLog<T>(fn: () => Promise<T>): Promise<T> {
  return unloggedScope.run(true, fn);
}

const openCalls = new Set<OpenCall>();
let nextCallId = 0;
let logLines = true;

/**
 * Stop the start and finish lines in this process. Only an ops script calls it
 * (`scripts/lib/pg-script-db.ts`): on a terminal the two lines per statement bury the
 * report. The open-call set is still kept. The Worker never calls it.
 */
export function silenceQueryLog(): void {
  logLines = false;
}

export interface OpenDbCalls {
  /** Database calls still waiting in this isolate, across every request it is serving. */
  count: number;
  oldest: { op: DbOperation; sql: string; waitingMs: number } | null;
}

export function snapshotOpenDbCalls(now = Date.now()): OpenDbCalls {
  let oldest: OpenCall | null = null;
  for (const call of openCalls) {
    if (now - call.startedAt > STALE_CALL_MS) {
      openCalls.delete(call);
    } else if (!oldest || call.startedAt < oldest.startedAt) {
      oldest = call;
    }
  }
  return {
    count: openCalls.size,
    oldest: oldest ? { op: oldest.op, sql: oldest.sql, waitingMs: now - oldest.startedAt } : null,
  };
}

/** Log the start of a call and add it to the open set. Inside {@link withoutQueryLog} the
 *  call only joins the set. */
export function beginQuery(op: DbOperation, sql: string): OpenCall {
  const unlogged = unloggedScope.getStore() === true;
  const startedAt = Date.now();
  const call: OpenCall = {
    id: ++nextCallId,
    op,
    sql: sql.slice(0, MAX_SQL_CHARS),
    startedAt,
    ...(unlogged ? { unlogged } : {}),
  };
  if (openCalls.size >= MAX_OPEN_CALLS) {
    const first = openCalls.values().next().value;
    if (first) openCalls.delete(first);
  }
  openCalls.add(call);
  if (logLines && !unlogged)
    console.log({
      message: `Starting DB Query - ${new Date(startedAt).toISOString()}`,
      query_id: call.id,
      op,
      sql: call.sql,
    });
  return call;
}

/** Log the finish of a call and drop it from the open set. `rows` is the row count. */
export function finishQuery(call: OpenCall, outcome: 'ok' | 'error', rows?: number | null): void {
  openCalls.delete(call);
  const finishedAt = Date.now();
  if (logLines && !call.unlogged)
    console.log({
      message: `Finished DB Query ${new Date(finishedAt).toISOString()}`,
      query_id: call.id,
      op: call.op,
      sql: call.sql,
      outcome,
      duration_ms: finishedAt - call.startedAt,
      ...(rows === undefined || rows === null ? {} : { rows }),
    });
}

/** Run `fn` between a start line and a finish line. */
export async function timedQuery<T>(
  op: DbOperation,
  sql: string,
  fn: () => Promise<T>,
): Promise<T> {
  const call = beginQuery(op, sql);
  try {
    const result = await fn();
    const rows = (result as { rowCount?: number | null } | null | undefined)?.rowCount;
    finishQuery(call, 'ok', rows);
    return result;
  } catch (error) {
    finishQuery(call, 'error');
    throw error;
  }
}
