/**
 * Phase 2.8 (AECI-54) error model. The canonical envelope is defined in
 * `docs/API_CONTRACTS.md` §3.3:
 *
 *   { error: { code, message, field?, details? }, trace_id: string }
 *
 * The SSR client (`apps/web/src/server-api-client.ts`) already parses against
 * `ApiErrorSchema` from `@aeci/shared`, so producing this exact shape on every
 * 4xx/5xx is the contract that lets `ServerApiError` carry structured info
 * back to SSR callers.
 *
 * Scope: `errorHandler()` is registered on both the root app (covering the
 * legacy `health` / `version` / `page-views` routes and the `*` catch-alls) and
 * the Phase 2.8 sub-router, so every 4xx/5xx across the API Worker emits the
 * canonical envelope (AECI-101). `page-views` and the catch-alls throw
 * `ApiError` / `ZodError`; `health` / `version` return responses directly and
 * don't throw today, so on them the root handler is future-proofing.
 */

import { ApiErrorCode } from '@aeci/shared';
import type { Context, ErrorHandler } from 'hono';
import { ZodError } from 'zod';

import { isTransientPlatformError } from './lib/transient-error';
import { logToPosthog } from './posthog';
import type { Env } from './env';
import { json } from './http';

type ResourceKind =
  // A license grant (AECI-1615). On the vendor accept route, another vendor's grant
  // answers this too, indistinguishable from an unknown id.
  | 'license_grant'
  // A published legal version on the notice re-send (AECI-1620). Admin-only.
  | 'legal_version'
  // A copyright notice or counter-notice in the log (AECI-1665). Admin-only.
  | 'dmca_notice'
  // A litigation hold (AECI-1638). Admin-only.
  | 'litigation_hold'
  // A claim offer (AECI-2428). Admin-only.
  | 'claim_offer'
  // An endpoint veto and a Sync Service pair report (AECI-2042). Another vendor's row
  // answers this too, indistinguishable from an unknown id.
  | 'veto'
  // AECI-2192: a Sync Service's objection to a removal.
  | 'veto_objection'
  // AECI-2449: a request to AECi to move an integration. Another vendor's request
  // answers this too, indistinguishable from an unknown id.
  | 'move_request'
  | 'pair_contest'
  | 'vendor_suspension'
  | 'abuse_cost_entry'
  | 'product'
  | 'product_version'
  | 'vendor'
  | 'integration'
  // A data-flow claim and the attestation on it (AECI-301). `claim` is the
  // 404 the whole `/api/vendor/claims/*` surface answers with — including for a
  // claim on an integration the caller owns neither endpoint of, which must be
  // indistinguishable from a claim that does not exist.
  | 'claim'
  | 'attestation'
  // The connector catalogue a `managed_by` flip addresses (AECI-720). Unlike the
  // vendor-scoped 404s above there is nothing to hide here — a catalogue id is the
  // review app's own record id and the caller is an authenticated admin.
  | 'connector_catalog'
  // One mapping row on a connector catalogue (AECI-724). On the vendor route a
  // mapping on another vendor's catalogue answers this too, indistinguishable from
  // an unknown id.
  | 'connector_stub_mapping'
  // A row on the Google re-crawl worklist (AECI-946). Nothing to hide here
  // either: the caller is an authenticated admin and the id is an autoincrement
  // the same screen just handed them. The 404 exists because the row may have
  // been cleared by another operator, or another tab, between read and click.
  | 'reindex_queue_row'
  // A sending switch key (AECI-1224): neither a registry id nor `support-copy`.
  | 'notification_setting'
  // An AECi field lock (AECI-1237). The caller is an authenticated admin.
  | 'field_override'
  // AECi's correction of one data flow (AECI-2139). The caller is an authenticated admin.
  | 'flow_correction'
  // An AECi value hide (AECI-1238 §11d.7). The caller is an authenticated admin.
  | 'field_hide'
  // A vendor's product request (AECI-1377). Admin-only on the PATCH.
  | 'product_request'
  // A vendor with no billing account yet, on the admin license grant (AECI-1370).
  // `details.id` is the VENDOR id: the account has none until one exists.
  | 'billing_account'
  // One license: the admin license edit (AECI-1371), and the vendor early-unassign
  // request (AECI-1373). On the vendor route, a license not on the caller's billing
  // account and no such license answer the same, so another vendor's id reveals nothing.
  | 'license'
  // An early-unassign request on `/admin/requests` (AECI-1373). Admin-only.
  | 'license_release_request'
  // A product proposal to an owner seat (AECI-1417). On the vendor route another
  // vendor's proposal and no such proposal answer the same.
  | 'product_proposal'
  // A pending claim or listing confirmation (AECI-1435): the emailed token matched
  // no row. The 404 never echoes the token.
  | 'request_confirmation'
  // A private row thread and one of its messages (AECI-1535). Answered only after
  // the claim's endpoint check, so it discloses nothing about another vendor.
  | 'claim_thread'
  | 'claim_thread_message'
  | 'category'
  | 'audience'
  | 'phase'
  | 'trade'
  | 'review'
  // A vendor's reply to a review (AECI-1176). Answered only after the review's
  // ownership has settled, so it discloses nothing the caller cannot already see.
  // An unknown, unowned or unapproved review answers `review` instead.
  | 'review_response'
  // A reviewer update to a published review (AECI-1613). Admin-only lookup.
  | 'review_update'
  | 'vendor_request'
  // A vendor seat and the pending invite to one (AECI-664). Both are the SAME
  // 404 a cross-vendor id gets: an owner probing `/api/vendor/seats/invites/:id`
  // must not be able to tell "no such invite" from "that invite belongs to
  // another vendor", and a spent token must look exactly like an unknown one.
  | 'seat'
  | 'seat_invite'
  // A mapping in `slug_redirects` (AECI-978). The 404 here is the ORDINARY case,
  // not an error: the detail resolvers ask this endpoint about every slug that
  // already missed, and almost all of them are junk.
  | 'slug_redirect'
  // An integration field contest (AECI-1008). The vendor surface answers this 404
  // for a contest the caller neither filed nor decides, which must look exactly
  // like one that does not exist.
  | 'contest'
  | 'profile';

export type ApiErrorOptions = {
  /** Set for `VALIDATION_FAILED` so the SSR client can target the field. */
  field?: string;
  /** Free-form structured context (e.g. `{ resource, slug }` for 404s). */
  details?: unknown;
  /**
   * Seconds the caller should wait before retrying, rendered as the
   * `Retry-After` RESPONSE HEADER (AECI-773).
   *
   * `docs/API_CONTRACTS.md` §4.1 has promised this on `429` since Phase 2.8 and
   * until AECI-773 nothing ever sent it: `ApiError` had no header channel and
   * {@link renderApiError} called `json()` with a status and nothing else. So
   * every 429 this Worker has ever returned — including the shipped
   * `INVITE_DAILY_LIMIT` rejection — told the caller to back off without
   * telling it for how long.
   *
   * A **header**, never a body field: the §3.3 envelope and `ApiErrorSchema`
   * are untouched, so `apps/web/src/server-api-client.ts` parses exactly as
   * before. Emitted as whole delta-seconds (RFC 9110 §10.2.3), never an
   * HTTP-date.
   *
   * Deliberately a single typed number rather than a general
   * `headers?: Record<string, string>` bag. A general bag would let any thrown
   * error set any response header — including `Vary`, which the AECI-549
   * `no-restricted-syntax` rule cannot see through an object it does not
   * construct. One field, one meaning, one formatting site.
   */
  retryAfterSeconds?: number;
};

/**
 * Typed error thrown from a handler that the middleware converts into the
 * `ApiErrorSchema` envelope. Mirrors the class shape documented in
 * `docs/API_CONTRACTS.md` §4.2.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly field?: string;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: ApiErrorCode, message: string, options: ApiErrorOptions = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.field = options.field;
    this.details = options.details;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * Convenience factory for typed 404s. The AECI-54 acceptance criteria call for
 * 404 responses to identify the missing resource and slug/id; the canonical
 * realisation is `{ error: { code: 'NOT_FOUND', message, details: { resource, slug | id } }, trace_id }`.
 * Tests assert `details.resource` and `details.slug` (or `details.id`) directly.
 */
export function notFoundError(
  resource: ResourceKind,
  identifier: { slug?: string; id?: string },
): ApiError {
  const label = identifier.slug ?? identifier.id ?? '(unknown)';
  return new ApiError(404, ApiErrorCode.NOT_FOUND, `${resource} not found: ${label}`, {
    details: { resource, ...identifier },
  });
}

/**
 * Flatten an error's `cause` chain into a single readable string. D1/SQLite
 * (and `fetch`/other wrappers) attach the underlying failure as `err.cause`,
 * which `err.message` alone drops — so a `db.batch` rejection surfaces here as a
 * generic "D1_ERROR" with the actual reason (`SQLITE_CONSTRAINT`, a failing
 * statement, "too many SQL variables", …) one link down. Walks up to 4 links
 * defensively (cyclic/rogue `cause` chains can't hang the error path) and
 * returns `undefined` when there is no cause so callers can omit the field.
 */
function causeChain(error: unknown): string | undefined {
  const parts: string[] = [];
  let current: unknown = (error as { cause?: unknown } | null)?.cause;
  let depth = 0;
  while (current != null && depth < 4) {
    parts.push(current instanceof Error ? (current.stack ?? current.message) : String(current));
    current = (current as { cause?: unknown } | null)?.cause;
    depth += 1;
  }
  return parts.length ? parts.join('\n  caused by: ') : undefined;
}

/**
 * The `WRITE_FROZEN` ApiError in `error`'s `cause` chain (AECI-2618), or null. Matched by
 * class and code rather than by importing `WriteFrozenError`, because `lib/write-freeze.ts`
 * imports this module. Walks at most 6 links.
 */
function writeFrozenInCauseChain(error: unknown): ApiError | null {
  let current: unknown = (error as { cause?: unknown } | null)?.cause;
  for (let depth = 0; current != null && depth < 6; depth += 1) {
    if (current instanceof ApiError && current.code === ApiErrorCode.WRITE_FROZEN) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Extract the most useful field path from a `ZodError`. Returns `undefined` if
 * no issue has a path (top-level error) so the canonical envelope omits the
 * field entirely rather than emitting an empty string.
 */
function firstFieldFromZodError(error: ZodError): string | undefined {
  for (const issue of error.issues) {
    if (issue.path.length > 0) return issue.path.join('.');
    // A `.strict()` schema refusing a key reports it on the object itself, with
    // an empty path. Name the key, so a body sending a field the route no longer
    // takes (`website` on the owner edit since AECI-1155) is told which one.
    if (issue.code === 'unrecognized_keys' && issue.keys.length > 0) return issue.keys[0];
  }
  return undefined;
}

/**
 * Options for {@link errorHandler}.
 */
export type ErrorHandlerOptions = {
  /**
   * Log EVERY error — including the 4xx/409 *client* errors (validation,
   * malformed body, auth, slug conflict) — to Datadog, not just the unknown-500
   * branch. Off by default so the high-traffic public read endpoints don't emit
   * a log line per bot 404 or per validation 400.
   *
   * Set it for endpoints where Datadog must be the **authoritative, standalone
   * error record** — the review-app promote push (`POST /api/promote`,
   * `docs/REVIEW_APP_PROMOTE_API.md` §6): the operator needs to diagnose a
   * rejected promote from Datadog alone, without the HTTP response body. The log
   * carries the same `trace_id` returned in the envelope, so a caller-reported
   * `trace_id` pivots straight to the log line.
   */
  logClientErrors?: boolean;
  /**
   * `source` attribute stamped on every emitted log — the Datadog facet callers
   * filter on (e.g. `review-app-promote`). Threaded onto both the client-error
   * log (when `logClientErrors` is set) and the always-on unknown-500 log.
   */
  source?: string;
};

/**
 * Hono `onError` handler producing the `ApiErrorSchema` envelope for any
 * error thrown inside a handler. Three branches:
 *
 *   1. `ApiError` → caller intended this; reuse status/code/field/details. A
 *      `WRITE_FROZEN` ApiError wrapped in a Drizzle query error (AECI-2618) renders
 *      the same way, `Retry-After` included.
 *   2. `ZodError` → request validation failed; status 400, code
 *      `VALIDATION_FAILED`, field from the first issue path, details list the
 *      full issues array so the SSR client can render multi-field validation
 *      feedback later.
 *   3. Everything else → status 500, code `INTERNAL_ERROR` (503
 *      `DEPENDENCY_FAILURE` for a transient platform error, AECI-2472), log full stack to
 *      the observability plane (best-effort; each vendor leg no-ops without
 *      its own key). The
 *      message returned to the caller is deliberately generic — never leak
 *      internal error strings to the wire.
 *
 * Branches 1 & 2 (the client 4xx/409 errors) are **silent** by default — only
 * branch 3's unknown-500 logs to Datadog — so the high-traffic public read
 * endpoints don't emit a log line per bot 404 / validation 400. Pass
 * `errorHandler({ logClientErrors: true, source })` and branches 1 & 2 log too
 * (via `logRequestError`), for an endpoint where Datadog must be the
 * authoritative, standalone error record (the review-app promote push — see
 * {@link ErrorHandlerOptions}).
 *
 * Hono catches errors thrown by handlers and routes them here (rather than
 * propagating back through middleware `try/catch`). Each sub-router that
 * wants the canonical envelope registers this via `app.onError(errorHandler())`.
 *
 * `trace_id` is `crypto.randomUUID()`, and that is now the permanent answer
 * rather than a placeholder. The original note here promised it would become a
 * Datadog APM span id — no APM was ever provisioned, and PostHog has no
 * distributed-tracing product, so there is no span id to inherit (ADR 0024 /
 * POSTHOG_MIGRATION_SPEC.md §3.8 lists this as a knowingly-accepted gap, not a
 * regression). What makes the id useful is unchanged: the same value goes on
 * the error log and in the response envelope, so a user-reported id pivots
 * straight to its log line. Local `wrangler dev` OTel tracing
 * (`docs/local-tracing.md`) still gives real spans in development.
 *
 * Generic over the router's env so `Variables`-extended sub-routers (e.g. the
 * AECI-193 auth-spike router, whose middleware sets `c.get('user')`) can reuse
 * the same handler — the implementation only touches `Bindings`.
 */
export function errorHandler<E extends { Bindings: Env }>(
  options: ErrorHandlerOptions = {},
): ErrorHandler<E> {
  const { logClientErrors = false, source } = options;
  return (error, c) => {
    const traceId = crypto.randomUUID();

    if (error instanceof ApiError) {
      if (logClientErrors) logRequestError(c, error, traceId, source);
      return renderApiError(c, error, traceId);
    }

    // AECI-2618: the database guard refused a write on a frozen tier. Drizzle wraps a
    // failed query in a `DrizzleQueryError`, so the `WRITE_FROZEN` ApiError can sit one
    // link down. Answer it as the 503 it is, not as an unknown 500.
    const frozen = writeFrozenInCauseChain(error);
    if (frozen) {
      if (logClientErrors) logRequestError(c, frozen, traceId, source);
      return renderApiError(c, frozen, traceId);
    }

    if (error instanceof ZodError) {
      const field = firstFieldFromZodError(error);
      const validationError = new ApiError(
        400,
        ApiErrorCode.VALIDATION_FAILED,
        'Request failed validation',
        { field, details: { issues: error.issues } },
      );
      if (logClientErrors) logRequestError(c, validationError, traceId, source);
      return renderApiError(c, validationError, traceId);
    }

    // Unknown error — log and surface a generic 500. We deliberately do not
    // include the original message in the response body.
    const unknownError: unknown = error;
    const message = unknownError instanceof Error ? unknownError.message : String(unknownError);
    // D1/SQLite bury the real reason (UNIQUE/FK/CHECK violation, "too many SQL
    // variables", a failing statement) in `err.cause`, which the bare `err.message`
    // omits — so a `db.batch` 500 logged with only message+stack is undiagnosable
    // (the promote `_sendOrThrow` case). Flatten the cause chain into both the CF
    // console line and the Datadog log so the actual failure is visible.
    const cause = causeChain(unknownError);
    // AECI-2472: a transient platform failure (D1 overloaded, a lost connection, an
    // internal error) is the platform's fault, not ours, and the same call usually
    // works a moment later. Read-only D1 calls were already retried once in
    // `withD1QueryLog`. The wording stays neutral: a lost connection can come from KV,
    // a Workflow or service binding, or `fetch`, not only D1. Answer 503 so the caller
    // knows to try again, and keep the log at `error` under its own prefix.
    const transient = isTransientPlatformError(unknownError);
    const prefix = transient ? 'Transient platform error' : 'Unhandled error';
    console.error(`${prefix} in ${c.req.path}:`, unknownError, cause ? { cause } : '');
    logToPosthog(c.executionCtx, c.env, c.req.raw, {
      level: 'error',
      message: `${prefix}: ${message}`,
      ...(source ? { source } : {}),
      path: c.req.path,
      method: c.req.method,
      trace_id: traceId,
      stack: unknownError instanceof Error ? unknownError.stack : undefined,
      ...(cause ? { cause } : {}),
    });

    const internalError = transient
      ? new ApiError(503, ApiErrorCode.DEPENDENCY_FAILURE, 'Service temporarily unavailable')
      : new ApiError(500, ApiErrorCode.INTERNAL_ERROR, 'Internal server error');
    return renderApiError(c, internalError, traceId);
  };
}

/**
 * Emit a Datadog log for a handled `ApiError` (the 4xx/409 client errors, or an
 * ApiError-carried 5xx) so the failure — and its full structured detail — is
 * queryable in Datadog under the SAME `trace_id` the caller receives in the
 * response envelope. Level scales with status: 5xx → `error`, everything else →
 * `warn` (a client-fixable 4xx isn't a server fault, but must still be findable).
 * No-op without `POSTHOG_PROJECT_KEY` (the transport self-gates). Only reached when the
 * router opts in via `errorHandler({ logClientErrors: true })`.
 */
function logRequestError<E extends { Bindings: Env }>(
  c: Context<E>,
  error: ApiError,
  traceId: string,
  source: string | undefined,
): void {
  logToPosthog(c.executionCtx, c.env, c.req.raw, {
    level: error.status >= 500 ? 'error' : 'warn',
    message: `Request error ${error.status} ${error.code}: ${error.message}`,
    ...(source ? { source } : {}),
    code: error.code,
    // `http_status`, not `status`: the transport reserves the `status` key for the
    // Datadog log level (it becomes `warn`/`error`), so a numeric `status` here
    // would be silently overwritten before it reaches the intake.
    http_status: error.status,
    ...(error.field !== undefined ? { field: error.field } : {}),
    // The full detail the caller would otherwise only see in the response body —
    // e.g. the Zod `issues[]` for a VALIDATION_FAILED, or the slug-conflict target.
    ...(error.details !== undefined ? { details: error.details } : {}),
    path: c.req.path,
    method: c.req.method,
    trace_id: traceId,
  });
}

function renderApiError<E extends { Bindings: Env }>(
  c: Context<E>,
  error: ApiError,
  traceId: string,
): Response {
  const errorObject: Record<string, unknown> = {
    code: error.code,
    message: error.message,
  };
  if (error.field !== undefined) errorObject.field = error.field;
  if (error.details !== undefined) errorObject.details = error.details;

  // AECI-773. `json()` builds a `Headers` from `init.headers` and only DEFAULTS
  // `Content-Type` / `Cache-Control`, so adding one header composes with
  // nothing else touched. `Math.max(1, ...)` because `Retry-After: 0` is legal
  // and useless; `Math.ceil` because the header is whole seconds.
  const headers: Record<string, string> = {};
  if (error.retryAfterSeconds !== undefined) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(error.retryAfterSeconds)));
  }

  return json({ error: errorObject, trace_id: traceId }, { status: error.status, headers });
}
