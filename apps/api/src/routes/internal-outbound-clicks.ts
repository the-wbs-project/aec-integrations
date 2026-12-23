/**
 * The outbound-click export's ingest route (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §3.8,
 * `API_CONTRACTS.md` §6.12b):
 *
 *   POST /api/internal/outbound-clicks/day — replace one UTC day's click totals.
 *
 * ─── Who calls it ────────────────────────────────────────────────────────────
 *
 * `apps/api/scripts/outbound-clicks-export.ts`, run daily by
 * `.github/workflows/outbound-clicks-export.yml`. The runner holds the PostHog key, as
 * a GitHub Actions secret only. The Worker holds none (ADR 0024). Reached from the
 * public host through the SSR Worker's raw `/api/*` passthrough, like the IndexNow
 * runner's routes.
 *
 * ─── Auth, idempotency, and the limiter that is deliberately absent ──────────
 *
 * `Authorization: Bearer <OUTBOUND_CLICKS_INGEST_TOKEN>` (`requireBearerSecret`,
 * constant-time, 401 when the secret or the header is missing). Idempotent by day: a
 * second post of the same day replaces it whole. Not rate-limited
 * (`docs/waf-rate-limits.md` §6.2), on the IndexNow runner's footing: token-gated,
 * machine to machine, and the history backfill posts hundreds of days in one run, so a
 * limiter would turn a backfill red for no protection the token does not give.
 *
 * ─── Bounds ──────────────────────────────────────────────────────────────────
 *
 * A body over {@link MAX_BODY_BYTES} is refused with 413 before parsing. A day over
 * `OUTBOUND_CLICKS_MAX_ROWS_PER_DAY` rows, a malformed row or an impossible date is
 * refused with 400 by zod (the runner cuts a day at the cap first, so a 400 here is a
 * runner bug). The day must be a complete UTC day (before today), on or after
 * `OUTBOUND_CLICKS_FIRST_DAY`, and inside the 730-day retention, so the prune never
 * deletes a day the moment it lands.
 *
 * ─── Two posts of one day ────────────────────────────────────────────────────
 *
 * A day with more than 50 statements spans several `db.batch` calls, and D1 has no
 * transaction across them. Two posts of the same day at once can interleave: one
 * post's rows can land after the other's delete, and the day then holds a mix. The
 * workflow's concurrency group (`outbound-clicks-export`, never cancelled) runs one
 * export at a time, which prevents it. A manual `curl` to this route must never race
 * the job: dispatch the workflow instead.
 *
 * ─── Telemetry ───────────────────────────────────────────────────────────────
 *
 * `aeci.outbound_clicks.ingest{outcome:ok}` on every stored day: the job's liveness
 * heartbeat (`observability/posthog/project-config.json`). A 4xx or 5xx is logged under
 * `source:outbound-clicks-ingest` by the router's `onError`.
 *
 * No `audit_log` row: ADR 0022's 2026-12-16 amendment (`lib/outbound-clicks.ts`).
 */

import {
  ApiErrorCode,
  OUTBOUND_CLICKS_FIRST_DAY,
  OUTBOUND_CLICKS_RETENTION_DAYS,
  OutboundClickDayRequestSchema,
  OutboundClickDayResponseSchema,
  type OutboundClickDayResponse,
} from '@aeci/shared';
import { Hono, type Context } from 'hono';

import type { Env } from '../env';
import { ApiError, errorHandler } from '../errors';
import { json } from '../http';
import { shiftDay } from '../lib/admin-analytics';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { writeOutboundClickDay } from '../lib/outbound-clicks';
import { requireBearerSecret } from '../lib/review-auth';
import { submitMetricsBatch } from '../posthog';

type IngestContext = Context<{ Bindings: Env }>;

/** `source` on the router's error logs. */
const LOG_SOURCE = 'outbound-clicks-ingest';

/** The heartbeat the liveness sweep reads. */
export const OUTBOUND_CLICKS_INGEST_METRIC = 'aeci.outbound_clicks.ingest';

/** 5,000 rows of about 230 bytes each, with room. */
export const MAX_BODY_BYTES = 2_000_000;

/** `Authorization: Bearer <OUTBOUND_CLICKS_INGEST_TOKEN>`. Production only. */
export function requireOutboundClicksIngestAuth() {
  return requireBearerSecret(
    (env) => env.OUTBOUND_CLICKS_INGEST_TOKEN,
    'Missing or invalid outbound-click ingest credentials',
  );
}

async function readBody(c: IngestContext): Promise<unknown> {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    throw new ApiError(413, ApiErrorCode.PAYLOAD_TOO_LARGE, 'Body is too large');
  }
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, ApiErrorCode.PAYLOAD_TOO_LARGE, 'Body is too large');
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
  }
}

/** `POST /api/internal/outbound-clicks/day`. `now` is injectable for tests. */
export function createOutboundClickDayHandler(
  dbFor?: DbFactory,
  now: () => Date = () => new Date(),
) {
  return async (c: IngestContext): Promise<Response> => {
    const input = OutboundClickDayRequestSchema.parse(await readBody(c));
    const at = now();
    const today = at.toISOString().slice(0, 10);
    const floor = shiftDay(today, -OUTBOUND_CLICKS_RETENTION_DAYS);
    const earliest = floor > OUTBOUND_CLICKS_FIRST_DAY ? floor : OUTBOUND_CLICKS_FIRST_DAY;
    if (input.day >= today) {
      throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, 'day must be a complete UTC day', {
        field: 'day',
      });
    }
    if (input.day < earliest) {
      throw new ApiError(400, ApiErrorCode.VALIDATION_FAILED, `day must be ${earliest} or later`, {
        field: 'day',
      });
    }

    const { db } = writeDb(c, dbFor);
    const result = await writeOutboundClickDay(db, { ...input, pulledAt: at.toISOString() });

    try {
      submitMetricsBatch(c.executionCtx, c.env, c.req.raw, [
        {
          kind: 'count',
          metric: OUTBOUND_CLICKS_INGEST_METRIC,
          value: 1,
          tags: ['outcome:ok', `source:${input.source}`],
        },
      ]);
    } catch (error) {
      // Observability never breaks the route (a non-Worker harness has no context).
      console.warn('outbound-clicks-ingest: metric emit failed', error);
    }

    const body: OutboundClickDayResponse = {
      day: result.day,
      rows: result.rows,
      clicks: result.clicks,
      unattributed: result.unattributed,
      unresolved: result.unresolved,
      truncated: result.truncated,
      replaced: result.replaced,
    };
    validateResponseInDev(c.env, () => OutboundClickDayResponseSchema.parse(body));
    return json(body);
  };
}

/**
 * The sub-router `index.ts` mounts. Its own `onError` logs a 4xx too, so a refused
 * runner call is a PostHog log under `source:outbound-clicks-ingest`. The auth
 * middleware runs first, so an unauthenticated call never reaches D1.
 */
export function createOutboundClicksIngestRouter(
  dbFor?: DbFactory,
  now?: () => Date,
): Hono<{ Bindings: Env }> {
  const router = new Hono<{ Bindings: Env }>();
  router.onError(errorHandler({ logClientErrors: true, source: LOG_SOURCE }));
  router.post(
    '/api/internal/outbound-clicks/day',
    requireOutboundClicksIngestAuth(),
    createOutboundClickDayHandler(dbFor, now),
  );
  return router;
}
