/**
 * Inbound webhook endpoints.
 *
 *   POST /api/webhooks/linear   — Linear → Site moderation sync (AECI-212 / Phase 6.5).
 *   POST /api/webhooks/resend   — Resend delivery events (AECI-1222). See
 *                                 `createResendWebhookHandler` below.
 *   POST /api/webhooks/stripe   — Stripe billing events (AECI-1500). See
 *                                 `createStripeWebhookHandler` at the end of this file.
 *
 * This is the inbound half of the bidirectional Linear↔Supabase sync
 * (`STAGE_1_SPEC.md` §26.4, `STAGE_1_PHASE_6_SPEC.md` §6.3). When an admin moves
 * a vendor-request's issue in Linear, Linear POSTs a data-change webhook here; we
 * HMAC-verify it, map the issue's new workflow-state category to a
 * `vendor_requests.status`, and — when that changes the request — update the row,
 * mirror the `workflow_instance`, and append a `workflow_transitions` row
 * (`actor_type:'workflow'` recorded in metadata, since the table has no such
 * column) plus an `audit_log` row, all in one transaction (AGENTS.md / §26.1:
 * every state-changing write logs; failure rolls back).
 *
 * **Lean tracking (Stage-1 §26.3 relaxation, Phase 6 Spec §5):** transitions are
 * *recorded*, not *enforced* — no guarded FSM. The status mapping keys on Linear
 * `state.type` (a fixed enum), not the workspace's custom `state.name`.
 *
 * **Lookup contract:** the request's `workflow_instance.linear_issue_id` stores
 * Linear's issue node id (the webhook's `data.id`), populated by the Linear
 * client (Phase 6.4 / AECI-211). Until that lands, every lookup misses and the
 * webhook is a safe no-op — which is also the "unknown issue id → no-op"
 * acceptance criterion. The Linear-app moderation surface only ever holds vendor
 * requests, so we scope the lookup to the `vendor_claim` / `correction_request`
 * workflow types (never `review_moderation`, which has no Linear issue).
 *
 * No cache invalidation: `vendor_requests` are admin-only and render on no
 * cacheable SSR page, so there is no `Cache-Tag` to purge.
 *
 * The handler reads the raw body once (the HMAC is over the exact bytes), capped
 * at {@link LINEAR_WEBHOOK_MAX_BYTES}, and refuses a delivery whose signed
 * `webhookTimestamp` is more than a minute from now (AECI-2417). The status change
 * is one atomic `db.batch` (ADR 0016 / AECI-253, AECI-249).
 */

import {
  ApiErrorCode,
  LinearWebhookSchema,
  ResendEmailEventDataSchema,
  ResendWebhookSchema,
  type LinearWebhook,
} from '@aeci/shared';
import { type AuditLogEntry } from '@aeci/shared/audit-log';
import { type WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { forwardAuditBatch } from '../lib/moderation-forward';
import { vendorRequests, workflowInstances } from '../db/schema';
import { logToPosthog, submitCount } from '../posthog';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { json } from '../http';
import {
  auditInsert,
  workflowTransitionInsert,
  type BatchStmt,
  type BatchTuple,
} from '../lib/audit';
import { writeDb, type DbFactory } from '../lib/handler-utils';
import { verifyLinearSignature } from '../lib/linear-webhook-auth';
import { restoredWorkflowId } from '../lib/workflow-restore';
import {
  classifyEvent,
  isHandledEventType,
  isRegistryId,
  metricTier,
  recordDeliveryEvent,
  shortEventType,
  UNKNOWN_NOTIFICATION,
} from '../lib/notifications/delivery-events';
import { isRedirectTier, STAGING_REDIRECT_RECIPIENT } from '../lib/notifications/delivery-policy';
import { verifySvixSignature } from '../lib/resend-webhook-auth';
import {
  sendLicensesGrantedEmail,
  sendManagedEndedEmail,
  sendPaymentFailedEmail,
  sendRenewalCancelledEmail,
} from '../lib/email';
import { stripeClientFromEnv, type StripeClient } from '../lib/stripe';
import { verifyStripeSignature } from '../lib/stripe-webhook-auth';
import {
  handleStripeEvent,
  parseStripeEvent,
  StripeTransientError,
  type StripeWebhookDeps,
} from '../lib/stripe-webhook-events';
import { runBatch } from '../db/batch';

// ─── Status mapping ───────────────────────────────────────────────────────────

/** `vendor_requests.status` vocabulary (schema default `open`). */
type VendorRequestStatus = 'open' | 'in_review' | 'resolved' | 'rejected';

/**
 * Linear `state.type` → `vendor_requests.status`. Keyed on the stable workflow
 * category, not the custom display name, so it survives workspace-specific state
 * renames. `completed`/`canceled` are the terminal moderation outcomes;
 * `started` means an admin is actively working it. An unmapped type → no-op.
 */
const STATE_TYPE_TO_STATUS: Record<string, VendorRequestStatus> = {
  triage: 'open',
  backlog: 'open',
  unstarted: 'open',
  started: 'in_review',
  completed: 'resolved',
  canceled: 'rejected',
};

/** `workflow_instances.final_outcome` for terminal statuses (§26.2). */
const TERMINAL_OUTCOME: Partial<Record<VendorRequestStatus, string>> = {
  resolved: 'completed',
  rejected: 'rejected',
};

/** The largest Linear webhook body read, refused 413 before the signature is checked
 *  (AECI-2417). An Issue delivery carries the issue's description and `updatedFrom`,
 *  so this sits above the Resend and Stripe caps to leave room for a long description. */
export const LINEAR_WEBHOOK_MAX_BYTES = 1024 * 1024;

/** How far `webhookTimestamp` may be from now, either way, before the delivery is
 *  refused as a replay. One minute, as Linear's webhook docs advise (AECI-2417). */
export const LINEAR_WEBHOOK_MAX_SKEW_MS = 60_000;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** A no-op acknowledgement. Linear only cares about the 2xx; the body aids
 *  debugging and the test assertions. */
function ack(applied: boolean, reason: string): Response {
  return json({ ok: true, applied, reason }, { status: 200 });
}

// ─── Handler ─────────────────────────────────────────────────────────────────

export function createLinearWebhookHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    // Read the exact bytes once — the HMAC is over the raw body, and re-reading
    // a consumed stream would fail. Capped before the signature check, so an
    // unsigned caller cannot make the Worker buffer a huge body (AECI-2417).
    const rawBody = await readCappedBody(c.req.raw, LINEAR_WEBHOOK_MAX_BYTES, 'Linear');

    // 1. Verify the signature. Fail closed (missing header/secret → 401).
    const ok = await verifyLinearSignature(
      rawBody,
      c.req.header('Linear-Signature'),
      c.env.LINEAR_WEBHOOK_SIGNING_SECRET,
    );
    if (!ok) {
      submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.webhooks.linear.hmac_failure', 1);
      throw new ApiError(401, ApiErrorCode.UNAUTHENTICATED, 'Invalid Linear webhook signature');
    }

    // 2. Parse + validate. Malformed JSON → 400; schema miss → ZodError → 400.
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const payload: LinearWebhook = LinearWebhookSchema.parse(parsed);

    // 2b. Refuse a replay (AECI-2417). `webhookTimestamp` is inside the signed body,
    //     so it cannot be changed without breaking the signature. Linear's docs ask
    //     receivers to refuse a delivery more than a minute from now. A refused
    //     delivery gets a non-2xx, so Linear retries it. The docs define the
    //     timestamp as when the webhook was sent, so a retry should carry a new one.
    const skewMs = Math.abs(Date.now() - payload.webhookTimestamp);
    if (skewMs > LINEAR_WEBHOOK_MAX_SKEW_MS) {
      console.warn({ message: 'webhooks.linear.stale', skew_ms: skewMs });
      throw new ApiError(401, ApiErrorCode.UNAUTHENTICATED, 'Linear webhook timestamp is stale');
    }

    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.webhooks.linear.receipt', 1, [
      `type:${payload.type}`,
      `action:${payload.action}`,
    ]);

    // 3. Only Issue state changes drive the sync. Comments, removes, creates,
    //    and updates that don't carry a state are acknowledged but ignored.
    if (payload.type !== 'Issue' || payload.action !== 'update' || !payload.data.state) {
      return ack(false, 'not an issue state change');
    }
    const targetStatus = STATE_TYPE_TO_STATUS[payload.data.state.type];
    if (!targetStatus) return ack(false, `unmapped state type: ${payload.data.state.type}`);

    const { db } = writeDb(c, dbFor);

    // 4. Resolve the vendor request behind this Linear issue. The instance's
    //    linear_issue_id is Linear's issue node id (= data.id). The request row
    //    carries the same id, and is the fallback when the instance is gone: the
    //    legal retention prune deletes a workflow four years after its last action
    //    (AECI-1913), and the batch below re-creates it. Unknown → no-op.
    const workflow = await db.query.workflowInstances.findFirst({
      columns: { id: true, entityId: true },
      where: and(
        eq(workflowInstances.linearIssueId, payload.data.id),
        inArray(workflowInstances.workflowType, ['vendor_claim', 'correction_request']),
      ),
    });

    const request = await db.query.vendorRequests.findFirst({
      columns: { id: true, status: true, kind: true },
      where: workflow
        ? eq(vendorRequests.id, workflow.entityId)
        : eq(vendorRequests.linearIssueId, payload.data.id),
    });
    if (!request) return ack(false, workflow ? 'request not found' : 'unknown issue');
    // A deterministic id (`lib/workflow-restore.ts`): two concurrent deliveries that both
    // find no instance collide on the primary key, the second batch fails whole, and
    // Linear redelivers it against the restored row. A random id would let both commit.
    const workflowId = workflow?.id ?? restoredWorkflowId('request', request.id);

    const currentStatus = request.status as VendorRequestStatus;
    if (currentStatus === targetStatus) return ack(false, 'already in sync');

    // 5. AECI-1421: a claim is decided on AECi, never in Linear. Grant and Reject on
    //    /admin/claims, or the owner's Accept and Decline, are the only ways a claim
    //    ends, because only they write the seat, the invite and the claimant's email.
    //    So for a claim the webhook syncs open ↔ in_review and nothing else:
    //    - A decided claim stays decided. Without this, any touch on its issue
    //      (assign, label, triage) moved a resolved or rejected claim back to open.
    //    - Done or Canceled on an undecided claim writes nothing. Done used to
    //      resolve it with no seat, and Grant then refused it for good.
    //    Our own push to Done/Canceled echoes back here and lands on one of these
    //    acks or on "already in sync". Corrections keep the full mapping.
    const isTerminal = targetStatus === 'resolved' || targetStatus === 'rejected';
    if (request.kind === 'claim') {
      if (currentStatus === 'resolved' || currentStatus === 'rejected') {
        return ack(false, 'terminal');
      }
      if (isTerminal) return ack(false, 'claim decided on site only');
    }

    // 6. Apply: status + instance mirror + transition + audit, in one atomic batch.
    const now = new Date().toISOString();
    const metadata = {
      source: 'linear-webhook',
      actor_type: 'workflow',
      linear_action: payload.action,
      linear_issue_id: payload.data.id,
      linear_state_name: payload.data.state.name,
      linear_state_type: payload.data.state.type,
      linear_url: payload.url,
    };
    const workflowEntry: WorkflowTransitionEntry = {
      workflowId,
      fromState: currentStatus,
      toState: targetStatus,
      actorId: null,
      reason: 'linear webhook',
      metadata,
    };
    const auditEntry: AuditLogEntry = {
      actorType: 'workflow',
      action: 'vendor_request.status_changed',
      entityType: 'vendor_request',
      entityId: request.id,
      beforeState: { status: currentStatus },
      afterState: { status: targetStatus },
      metadata,
    };

    const instanceState = {
      currentState: targetStatus,
      completedAt: isTerminal ? now : null,
      finalOutcome: isTerminal ? (TERMINAL_OUTCOME[targetStatus] ?? null) : null,
    };
    const stmts: BatchStmt[] = [
      db
        .update(vendorRequests)
        // resolvedById stays null — the actor is the workflow, not a profile.
        // resolvedAt is set/cleared unconditionally so a reverse transition (an
        // admin reopening a resolved/rejected issue in Linear → a non-terminal
        // status) doesn't leave a stale resolution time on an active row.
        // linearIssueUrl (AECI-261): the webhook carries the issue permalink, so
        // persist it here too — also backfills rows linked before this column existed.
        .set({
          status: targetStatus,
          resolvedAt: isTerminal ? now : null,
          linearIssueUrl: payload.url,
        })
        .where(eq(vendorRequests.id, request.id)),
      workflow
        ? db
            .update(workflowInstances)
            // Mirror the request: clear completedAt/finalOutcome on a reverse
            // transition so the instance never reads as terminal while active — and
            // so a reopened instance reappears in `workflow_instances_state_idx`
            // (the `WHERE completed_at IS NULL` partial index reconciliation scans).
            .set(instanceState)
            .where(eq(workflowInstances.id, workflowId))
        : db.insert(workflowInstances).values({
            id: workflowId,
            workflowType: request.kind === 'claim' ? 'vendor_claim' : 'correction_request',
            entityId: request.id,
            linearIssueId: payload.data.id,
            ...instanceState,
          }),
      workflowTransitionInsert(db, workflowEntry),
      auditInsert(db, auditEntry),
    ];
    await runBatch(db, stmts as BatchTuple);

    // Best-effort §26.5 forwards AFTER the atomic commit, in ONE request (AECI-1112).
    forwardAuditBatch(c, [auditEntry], [workflowEntry], 'linear-webhook');

    return ack(true, `${currentStatus}→${targetStatus}`);
  };
}

// ─── Resend delivery webhook (AECI-1222) ─────────────────────────────────────

/** The delivery metric. One count per event, never an address or a hash. */
export const EMAIL_DELIVERY_METRIC = 'aeci.email.delivery';

/** The largest Resend webhook body read. A delivery event is about 1 KB; Svix caps a message
 *  far below this. Anything larger is refused 413 before the signature is checked. */
export const RESEND_WEBHOOK_MAX_BYTES = 256 * 1024;

/** Set once this isolate has warned about an unusable `RESEND_WEBHOOK_SECRET`. The metric
 *  still counts every rejected request; the log line is once per isolate, so a missing
 *  secret cannot turn every retried delivery into a log line. */
let warnedAboutSecret = false;

/** Test seam: forget the once-per-isolate warn. */
export function resetResendSecretWarning(): void {
  warnedAboutSecret = false;
}

function payloadTooLarge(sender: string): ApiError {
  return new ApiError(413, ApiErrorCode.PAYLOAD_TOO_LARGE, `${sender} webhook body is too large`);
}

/**
 * Read the raw body as text, refusing more than {@link RESEND_WEBHOOK_MAX_BYTES}. A declared
 * `Content-Length` over the cap is refused before any byte is read. A body with no declared
 * length (chunked) is read up to the cap and then cancelled, so the limit holds either way.
 */
export function readResendBody(request: Request): Promise<string> {
  return readCappedBody(request, RESEND_WEBHOOK_MAX_BYTES, 'Resend');
}

/** {@link readResendBody} for any cap: 413 above `maxBytes`. The Stripe webhook shares it. */
export async function readCappedBody(
  request: Request,
  maxBytes: number,
  sender: string,
): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) throw payloadTooLarge(sender);
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw payloadTooLarge(sender);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A rejected signature, tagged with the reason. */
export const RESEND_SIGNATURE_FAILURE_METRIC = 'aeci.webhooks.resend.signature_failure';

type DeliveryOutcome = 'recorded' | 'replay' | 'other_tier' | 'untagged' | 'ignored';

/**
 * `POST /api/webhooks/resend`: record Resend's delivery events (`docs/email.md` §Delivery
 * webhooks, `API_CONTRACTS.md` §6.11).
 *
 * 1. Read the raw body once, capped at {@link RESEND_WEBHOOK_MAX_BYTES} (413 above it), and
 *    verify the Svix signature (`lib/resend-webhook-auth.ts`). Any failure, including an
 *    unset `RESEND_WEBHOOK_SECRET`, is a 401 before the body is parsed, and counts
 *    `aeci.webhooks.resend.signature_failure{reason}` per request. An unset secret also
 *    warns, once per isolate, because it rejects every delivery.
 * 2. Parse the envelope (`type`, `created_at`). Malformed JSON or an envelope miss is a 400.
 * 3. Only the five delivery types are recorded. Any other type, opens, clicks, contact and
 *    domain events included, is a 200 with nothing stored, whatever its `data` holds. Only a
 *    recorded type has its `data` validated, and a miss there is a 400.
 * 4. Keep only this tier's events (`classifyEvent`), then join and insert ONE row
 *    (`recordDeliveryEvent`; an event naming several addresses is stored unattributed). A
 *    replayed `svix-id` inserts nothing and answers 200.
 * 5. Count `aeci.email.delivery` once per event, tagged `event`, `template`, `tier`, `outcome`.
 *
 * Log-class: no `audit_log` row, no cache purge (nothing it writes renders on a page), and no
 * in-Worker rate limit (no actor to key on, and Resend retries a 429).
 */
export function createResendWebhookHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const rawBody = await readResendBody(c.req.raw);

    const verified = await verifySvixSignature({
      id: c.req.header('svix-id'),
      timestamp: c.req.header('svix-timestamp'),
      signature: c.req.header('svix-signature'),
      rawBody,
      secret: c.env.RESEND_WEBHOOK_SECRET,
    });
    if (!verified.ok) {
      count(c, RESEND_SIGNATURE_FAILURE_METRIC, 1, [`reason:${verified.reason}`]);
      if (
        !warnedAboutSecret &&
        (verified.reason === 'missing_secret' || verified.reason === 'bad_secret')
      ) {
        warnedAboutSecret = true;
        try {
          logToPosthog(c.executionCtx, c.env, c.req.raw, {
            level: 'warn',
            source: 'resend-webhook',
            message: `RESEND_WEBHOOK_SECRET is ${
              verified.reason === 'missing_secret' ? 'not set' : 'not a whsec_ base64 value'
            }: every Resend delivery event is rejected`,
          });
        } catch {
          // Telemetry must never change the response.
        }
      }
      throw new ApiError(401, ApiErrorCode.UNAUTHENTICATED, 'Invalid Resend webhook signature');
    }
    const svixId = c.req.header('svix-id')!;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const payload = ResendWebhookSchema.parse(parsed);

    // The type decides before `data` is read: a contact or domain event carries no
    // `email_id`, and a 400 for it would have Resend retry an event we never record.
    if (!isHandledEventType(payload.type) || payload.data === undefined) {
      delivery(c, 1, 'other', UNKNOWN_NOTIFICATION, 'other', 'ignored');
      return resendAck(0, `ignored event type: ${payload.type}`);
    }
    const event = shortEventType(payload.type);
    const data = ResendEmailEventDataSchema.parse(payload.data);

    const classification = classifyEvent(c.env, data);
    if (classification.kind === 'drop') {
      // The template stays `unknown` on a drop, so a foreign tag can never add a series.
      delivery(
        c,
        1,
        event,
        UNKNOWN_NOTIFICATION,
        metricTier(classification.tier),
        classification.reason,
      );
      return resendAck(0, classification.reason);
    }

    const { db } = writeDb(c, dbFor);
    const result = await recordDeliveryEvent(db, {
      svixId,
      eventType: payload.type,
      occurredAt: payload.created_at,
      data,
      classification,
      emailBcc: c.env.EMAIL_BCC,
      redirectRecipient: isRedirectTier(c.env) ? STAGING_REDIRECT_RECIPIENT : undefined,
    });

    const outcome = result.inserted ? 'recorded' : 'replay';
    delivery(
      c,
      1,
      event,
      templateTag(result.notificationId),
      metricTier(classification.tier),
      outcome,
    );
    return resendAck(result.inserted ? 1 : 0, outcome);
  };
}

/** A registry id, or `unknown`. Keeps the `template` tag on the registry's vocabulary. */
function templateTag(notificationId: string): string {
  return isRegistryId(notificationId) ? notificationId : UNKNOWN_NOTIFICATION;
}

function resendAck(recorded: number, reason: string): Response {
  return json({ ok: true, recorded, reason }, { status: 200 });
}

function delivery(
  c: Context<{ Bindings: Env }>,
  value: number,
  event: string,
  template: string,
  tier: string,
  outcome: DeliveryOutcome,
): void {
  count(c, EMAIL_DELIVERY_METRIC, value, [
    `event:${event}`,
    `template:${template}`,
    `tier:${tier}`,
    `outcome:${outcome}`,
  ]);
}

/** `submitCount`, wrapped so telemetry can never turn an acknowledged event into a 500
 *  (which would make Resend retry an event already stored). */
function count(c: Context<{ Bindings: Env }>, name: string, value: number, tags: string[]): void {
  try {
    submitCount(c.executionCtx, c.env, c.req.raw, name, value, tags);
  } catch {
    // Telemetry must never change the response.
  }
}

// ─── Stripe billing webhook (AECI-1500, E9.2) ────────────────────────────────

/** The largest Stripe webhook body read. An event is a few KB; Stripe's own payloads stay far
 *  below this. Anything larger is refused 413 before the signature is checked. */
export const STRIPE_WEBHOOK_MAX_BYTES = 256 * 1024;

/** A rejected signature, tagged with the reason. */
export const STRIPE_SIGNATURE_FAILURE_METRIC = 'aeci.webhooks.stripe.signature_failure';

/** Set once this isolate has warned about an unset `STRIPE_WEBHOOK_SECRET`. */
let warnedAboutStripeSecret = false;

/** Test seam: forget the once-per-isolate warn. */
export function resetStripeSecretWarning(): void {
  warnedAboutStripeSecret = false;
}

/** The webhook's collaborators, injected so specs never reach Stripe, Resend or GoTrue. */
export interface StripeWebhookHandlerDeps extends Omit<StripeWebhookDeps, 'stripe'> {
  /** Defaults to `stripeClientFromEnv`. */
  stripeFor?: (env: Env) => StripeClient | null;
}

/**
 * `POST /api/webhooks/stripe`: apply Stripe's billing events to the licenses
 * (`API_CONTRACTS.md` §6.11, `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2).
 *
 * 1. Read the raw body once, capped at {@link STRIPE_WEBHOOK_MAX_BYTES} (413 above it), and
 *    verify `Stripe-Signature` (`lib/stripe-webhook-auth.ts`). Any failure, an unset
 *    `STRIPE_WEBHOOK_SECRET` included, is a 401 before the body is parsed, and counts
 *    `aeci.webhooks.stripe.signature_failure{reason}`. An unset secret also warns, once per
 *    isolate. The route does not read `STRIPE_CHECKOUT_ENABLED`.
 * 2. Parse the envelope. Malformed JSON or a non-event body is a 400.
 * 3. Apply it (`lib/stripe-webhook-events.ts`): 200 with the outcome (`synced`, `no_change`,
 *    `notified`, `unlinked`, `skipped`, `replay`, `ignored`). A transient Stripe failure on
 *    the subscription re-read answers 503, and a D1 failure 500, so Stripe retries.
 *
 * No authz and no in-Worker rate limit: the signature is the gate, there is no actor to key
 * on, and Stripe retries a 429 (the Linear and Resend reasoning). The WAF skip rule for this
 * path is in `docs/waf-rate-limits.md`.
 */
export function createStripeWebhookHandler(
  dbFor: DbFactory = getDb,
  deps: StripeWebhookHandlerDeps = {},
): (c: Context<{ Bindings: Env }>) => Promise<Response> {
  return async (c) => {
    const rawBody = await readCappedBody(c.req.raw, STRIPE_WEBHOOK_MAX_BYTES, 'Stripe');

    const verified = await verifyStripeSignature({
      header: c.req.header('stripe-signature'),
      rawBody,
      secret: c.env.STRIPE_WEBHOOK_SECRET,
      nowMs: deps.now?.getTime(),
    });
    if (!verified.ok) {
      count(c, STRIPE_SIGNATURE_FAILURE_METRIC, 1, [`reason:${verified.reason}`]);
      if (!warnedAboutStripeSecret && verified.reason === 'missing_secret') {
        warnedAboutStripeSecret = true;
        try {
          logToPosthog(c.executionCtx, c.env, c.req.raw, {
            level: 'warn',
            source: 'stripe-webhook',
            message: 'STRIPE_WEBHOOK_SECRET is not set: every Stripe event is rejected',
          });
        } catch {
          // Telemetry must never change the response.
        }
      }
      throw new ApiError(401, ApiErrorCode.UNAUTHENTICATED, 'Invalid Stripe webhook signature');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const event = parseStripeEvent(parsed);
    if (!event) {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not a Stripe event');
    }

    const { db } = writeDb(c, dbFor);
    try {
      const result = await handleStripeEvent(c, db, event, {
        ...deps,
        stripe: (deps.stripeFor ?? ((env: Env) => stripeClientFromEnv(env)))(c.env),
        sendGranted: deps.sendGranted ?? sendLicensesGrantedEmail,
        sendEnded: deps.sendEnded ?? sendManagedEndedEmail,
        sendRenewalCancelled: deps.sendRenewalCancelled ?? sendRenewalCancelledEmail,
        sendPaymentFailed: deps.sendPaymentFailed ?? sendPaymentFailedEmail,
      });
      return json({ ok: true, event_id: event.id, outcome: result.outcome }, { status: 200 });
    } catch (error) {
      if (!(error instanceof StripeTransientError)) throw error;
      try {
        logToPosthog(c.executionCtx, c.env, c.req.raw, {
          level: 'warn',
          source: 'stripe-webhook',
          message: 'aeci.stripe.webhook_transient',
          stripe_event_id: event.id,
          reason: error.message,
        });
      } catch {
        // Telemetry must never change the response.
      }
      // Stripe retries any non-2xx with backoff for up to three days.
      return json(
        { ok: false, event_id: event.id, retry: true, reason: error.reason },
        { status: 503 },
      );
    }
  };
}
