/**
 * API Worker request-timing middleware (AECI-66 / Phase 2.20).
 *
 * Emits `aeci.api.query.duration_ms` (an OTLP histogram → server-side
 * p50/p95/p99) on every request, tagged by `endpoint` and `status_class`.
 * Registered top-level in `index.ts` so it wraps the legacy routes, the
 * Phase 2.8 sub-router, and the `*` fall-through alike.
 *
 *   - `endpoint` is the *pattern* of the route that answered (`trackDeepestRoute`, e.g.
 *     `/api/products/:slug`), NOT the concrete path — keeping tag cardinality
 *     bounded. Unmatched requests fall to `*`.
 *   - `status_class` (`2xx`/`4xx`/`5xx`) powers the error-rate widget and the
 *     error-rate alert. The Phase 2.8 sub-router's `onError` converts thrown
 *     `ApiError`/`ZodError` into a response before control returns here, so
 *     `await next()` resolves and the `finally` always runs.
 *
 * **The raw `status` tag was dropped (AECI-642 / POSTHOG_MIGRATION_SPEC.md
 * §3.5).** It multiplied this metric's series count by every distinct status
 * code observed per endpoint, against a PostHog guardrail of 1,000 metric
 * series per window — and series identity includes the resource attributes, so
 * `version` already doubles every dimension while two deploy versions are live.
 * The information is not lost: the exact status code lives on the error log for
 * the same request, which is where a drill-down belongs. A per-code split of a
 * duration histogram was never a real query. **No new tag goes on this metric
 * without redoing the §AW4 cardinality arithmetic.**
 *
 * Like the rest of the telemetry surface, this MUST NOT affect the response:
 * submission is fire-and-forget (`submitDistribution` → `ctx.waitUntil`), each
 * vendor leg no-ops without its own config, and the emit is wrapped so a failure
 * here can never surface to the client.
 *
 * **The slow-request timer (2026-11-03 stall).** The duration metric only exists once
 * a request ends, so a hung request reports nothing while it hangs, and a cancelled
 * one may never report. A timer fires at `SLOW_REQUEST_MS` instead: it logs
 * `api.request.slow` with the route pattern and the D1 calls still open, and counts
 * `aeci.api.request.slow`, which has no tags. The alert reads that count. It never
 * logs the raw path (AECI-2416).
 */

import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';

import { snapshotOpenD1Calls } from './db/d1-query-log';
import type { Env } from './env';
import { logToPosthog, submitCount, submitDistribution } from './posthog';

export const SLOW_REQUEST_MS = 10_000;
export const SLOW_REQUEST_METRIC = 'aeci.api.request.slow';

/**
 * The matched route pattern, never the concrete path (AECI-2416). A path can carry
 * a secret, such as the token in `/api/seat-invites/:token`, and anyone who reads
 * the logs could use it. A request no route matched reports `*`.
 */
function routePattern(c: Context<{ Bindings: Env }>, routeIndex: number): string {
  return routePath(c, routeIndex) || '*';
}

/**
 * Records the deepest route Hono dispatches for this request, and returns a reader.
 *
 * Hono 5 resets `c.req.routeIndex` as each `next()` returns. After `await next()`
 * this outermost middleware would read its own `/*`. Hono 4 left the index on the
 * deepest route reached, which is the route that answered. Dispatch indexes only
 * rise, so the highest index set is that route. The last matched route is not a
 * substitute: the `app.all('*')` fall-through in `index.ts` matches every request.
 */
function trackDeepestRoute(c: Context<{ Bindings: Env }>): () => number {
  const req = c.req;
  let current = req.routeIndex;
  let deepest = current;
  Object.defineProperty(req, 'routeIndex', {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (value: number) => {
      current = value;
      if (value > deepest) deepest = value;
    },
  });
  return () => deepest;
}

function reportSlowRequest(c: Context<{ Bindings: Env }>, start: number, routeIndex: number): void {
  try {
    const open = snapshotOpenD1Calls();
    const fields = {
      route: routePattern(c, routeIndex),
      method: c.req.method,
      elapsed_ms: Date.now() - start,
      d1_in_flight: open.count,
      oldest_d1_op: open.oldest?.op,
      oldest_d1_ms: open.oldest?.waitingMs,
      oldest_d1_sql: open.oldest?.sql,
    };
    console.warn({ message: 'api.request.slow', ...fields });
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'warn',
      message: 'api.request.slow',
      source: 'metrics-middleware',
      ...fields,
    });
    submitCount(c.executionCtx, c.env, c.req.raw, SLOW_REQUEST_METRIC, 1, []);
  } catch (error) {
    console.warn('metricsMiddleware: slow-request report failed', error);
  }
}

export function metricsMiddleware(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const start = Date.now();
    const deepestRoute = trackDeepestRoute(c);
    const slowTimer = setTimeout(
      () => reportSlowRequest(c, start, deepestRoute()),
      SLOW_REQUEST_MS,
    );
    try {
      await next();
    } finally {
      clearTimeout(slowTimer);
      try {
        const endpoint = routePattern(c, deepestRoute());
        const status = c.res.status;
        submitDistribution(
          c.executionCtx,
          c.env,
          c.req.raw,
          'aeci.api.query.duration_ms',
          Date.now() - start,
          [`endpoint:${endpoint}`, `status_class:${Math.floor(status / 100)}xx`],
        );
      } catch (error) {
        // Observability MUST NOT break the request path — including a missing
        // ExecutionContext in non-Worker test harnesses.
        console.warn('metricsMiddleware: emit failed', error);
      }
    }
  };
}
