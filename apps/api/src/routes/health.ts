import { sql } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { logToPosthog } from '../posthog';
import type { Env } from '../env';
import { json } from '../http';
import type { DbFactory } from '../lib/handler-utils';
import { dbRun } from '../db/raw';
import { withoutQueryLog } from '../db/query-log';

export type HealthResponse =
  | { ok: true; db: 'ok'; latencyMs: number }
  | { ok: false; db: 'error'; latencyMs: number; error: typeof HEALTH_DB_ERROR };

/**
 * The only error text the endpoint returns (AECI-2418). The raw database message can
 * describe the schema to any caller, so it goes to the error log, not the body.
 */
export const HEALTH_DB_ERROR = 'database unavailable';

/**
 * How long the probe waits for Postgres before it reports `db:error` (AECI-2635). A
 * Hyperdrive connect that hangs would otherwise hold the request until the server's
 * 50-second statement timeout, and the deploy gate would wait with it. Five seconds is
 * far above a healthy probe (one round trip through Hyperdrive) and far below that.
 */
export const HEALTH_DB_TIMEOUT_MS = 5_000;

/** The error a timed-out probe logs. Never returned to the caller. */
export class HealthTimeoutError extends Error {
  constructor(ms: number) {
    super(`database probe timed out after ${ms}ms`);
    this.name = 'HealthTimeoutError';
  }
}

/**
 * `GET /api/health`: `SELECT 1` on Postgres through the request's client (`getDb`, over
 * the Hyperdrive binding, ADR 0065 §2.1), bounded by {@link HEALTH_DB_TIMEOUT_MS}.
 * 200 `db:ok` or 500 `db:error`. Deploy and promote gates poll it
 * (`scripts/verify-health.sh`).
 *
 * The handler writes no log line on success (AECI-2418). The gates and uptime checks
 * call it often, and a line per call hid real events. The probe runs inside
 * `withoutQueryLog`, so the client's query log (`db/query-log.ts`) writes no start or
 * finish line for it or its connect. A hung probe still shows in the slow-request
 * snapshot. A
 * failure logs the database error with its latency, to the console and to PostHog Logs.
 */

/** Reject with {@link HealthTimeoutError} when `work` takes longer than `ms`. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HealthTimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createHealthHandler(
  dbFor: DbFactory = getDb,
  timeoutMs: number = HEALTH_DB_TIMEOUT_MS,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const started = performance.now();

    try {
      // `getDb` throws when the Hyperdrive binding is missing: that is a failed probe too.
      const { db } = dbFor(c.env);
      await withTimeout(
        withoutQueryLog(() => dbRun(db, sql`SELECT 1`)),
        timeoutMs,
      );
      const latencyMs = Math.round(performance.now() - started);
      const body: HealthResponse = { ok: true, db: 'ok', latencyMs };
      return json(body);
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      const errorMessage = error instanceof Error ? error.message : 'Unexpected error';
      const body: HealthResponse = { ok: false, db: 'error', latencyMs, error: HEALTH_DB_ERROR };
      console.error(`/api/health failed after ${latencyMs}ms`, error);
      logToPosthog(c.executionCtx, c.env, c.req.raw, {
        message: `/api/health failed: ${errorMessage} (${latencyMs}ms)`,
        level: 'error',
        route: '/api/health',
        outcome: 'db_error',
        latencyMs,
        db: 'error',
        error: errorMessage,
      });
      return json(body, { status: 500 });
    }
  };
}
