import { sql } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { logToPosthog } from '../posthog';
import type { Env } from '../env';
import { json } from '../http';
import type { DbFactory } from '../lib/handler-utils';
import { dbRun } from '../db/raw';

export type HealthResponse =
  | { ok: true; db: 'ok'; latencyMs: number }
  | { ok: false; db: 'error'; latencyMs: number; error: typeof HEALTH_DB_ERROR };

/**
 * The only error text the endpoint returns (AECI-2418). The raw D1 message can
 * describe the schema to any caller, so it goes to the error log, not the body.
 */
export const HEALTH_DB_ERROR = 'database unavailable';

/**
 * `GET /api/health`: `SELECT 1` over the `DB` binding. 200 `db:ok` or 500 `db:error`.
 * Deploy and promote gates poll it (`scripts/verify-health.sh`).
 *
 * A success writes no log line (AECI-2418). The gates and uptime checks call it
 * often, and a line per call hid real events. A failure logs the D1 error with
 * its latency, to the console and to PostHog Logs.
 */

export function createHealthHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const { db } = dbFor(c.env);
    const started = performance.now();

    try {
      await dbRun(db, sql`SELECT 1`);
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
