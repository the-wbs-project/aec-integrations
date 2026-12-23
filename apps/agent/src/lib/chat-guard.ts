/**
 * The guard in front of the catalog agent: input caps, then the Clef-flash gate (AECI-2490).
 * Plan: `docs/design/catalog-chat-plan.md` §5.
 *
 * ── Why route middleware, and not an agent hook ───────────────────────────────────────────
 * Checked against the installed `@flue/runtime` 2.3.1. No agent hook can stop the model call
 * cleanly. `useAgentStart` runs before the first model turn, but it can only append signals or
 * throw. A throw fails the submission after the message is already in the conversation's durable
 * history, so Sonnet would read the blocked message on the next turn. Route middleware in
 * `app.ts` runs before Flue admits the message at all, which is the pattern Flue's routing guide
 * documents for protecting a mount. A refused message is never stored and never reaches Sonnet.
 *
 * ── What a refusal looks like ──────────────────────────────────────────────────────────────
 * Flue has no way to put an assistant reply into a conversation without a model call. So a
 * refusal is an HTTP 422 in Flue's own error envelope, `{ error: { type, message, details, meta
 * } }`, with `type: 'message_refused'` and the polite text as `message`. The test page shows
 * that text as the agent's reply, marked as a refusal (AECI-2495). The refused message is not in
 * the conversation, so it does not count as a turn.
 *
 * ── Order, cheapest first ──────────────────────────────────────────────────────────────────
 *   1. Not a plain typed question (a `signal`, or attachments): refused. The plan allows no
 *      uploads, and a `signal` would otherwise skip the gate and still reach the model.
 *   2. Longer than the character cap: refused. No Clef call.
 *   3. The conversation already holds the turn cap: refused. No Clef call.
 *   4. A sent software list is rebuilt from the catalog (below). One D1 read, no model call.
 *   5. Clef-flash: `block` is refused. `pass`, `uncertain` and `error` go on to Flue.
 *
 * ── The software list is rebuilt from the catalog (AECI-2667) ─────────────────────────────
 * The creating send may carry `initialData.stack`, and its names reach the model's instructions
 * (`stackInstruction()` in `src/lib/stack.ts`). The gate reads only the message body, so the guard
 * rebuilds that list before Flue sees the request: each slug is looked up in the catalog and
 * carries the catalog's name, and an unknown slug is dropped (`vetStack()`). The request body is
 * rewritten in place. The client's own name never reaches Flue. A failed lookup is a 503, so a
 * conversation is never created with an unchecked list.
 *
 * Only `POST /:id` is guarded. Reads, aborts and attachment downloads pass straight through. A
 * body this guard cannot parse also passes through, so Flue answers it with its own 400 or 415.
 *
 * Each message that reaches step 1 leaves one `chat_message_gated` record: scores, decision,
 * caps and the `submissionId` Flue admitted it under. Never its text.
 *
 * The same gate result rides back to the sender in the `X-Chat-Gate-Usage` header, on the 202 and
 * on a refusal, so the test page adds the gate's cost to the answer (AECI-2556). Numbers only.
 */

import type { Context, Hono, MiddlewareHandler } from 'hono';

import { discardResponseBody } from '@aeci/shared/response-drain';

import {
  CHAT_LIMITS,
  GATE_CONFIG,
  refusalMessage,
  type ChatLimits,
  type GateConfig,
  type RefusalReason,
} from './chat-config';
import { gateAllows, runGate, type GateAiBinding, type GateResult } from './gate';
import { vetStack, type StackProduct } from './stack';
import { capturePosthogEvent, type PosthogCaptureEnv } from './posthog-capture';
import {
  CHAT_GATE_EVENT,
  GATE_USAGE_HEADER,
  gateEventProperties,
  gateUsageOf,
  type GateRecord,
} from './usage-record';

/** The bindings the guard reads. The app's `Env` satisfies it. */
export type ChatGuardEnv = PosthogCaptureEnv & { AI: unknown; DB: D1Database };

/** Flue's agent router is a Hono app. The guard only calls `request()` on it. */
export type AgentRouterLike = Pick<Hono, 'request'>;

export type ChatGuardOptions = {
  /** The AI Gateway id. The gate's Clef call rides the same gateway as Sonnet. */
  gatewayId: string;
  /** Questions already in a conversation. `null` when they cannot be counted. */
  countTurns: (c: Context, conversationId: string) => Promise<number | null>;
  limits?: ChatLimits;
  gate?: GateConfig;
  /** Where the gate record goes. Defaults to PostHog. */
  sendGateRecord?: (env: PosthogCaptureEnv, record: GateRecord) => Promise<void>;
  /** Rebuilds a sent software list from the catalog. Defaults to {@link vetStack} over `DB`. */
  vetStack?: (env: ChatGuardEnv, entries: readonly unknown[]) => Promise<StackProduct[]>;
};

const vetStackFromD1 = (env: ChatGuardEnv, entries: readonly unknown[]) =>
  vetStack(env.DB, entries);

/** The 503 for a software list that could not be checked. Flue's error envelope. */
export function softwareListUnavailableBody() {
  return {
    error: {
      type: 'software_list_unavailable',
      message: 'Your software list could not be checked just now. Please try again.',
      details: 'The message was not delivered to the agent.',
      meta: {},
    },
  };
}

/**
 * The request with `initialData.stack` rebuilt from the catalog, or `null` when the body carries
 * no list to rebuild. A `stack` that is not an array is left alone, so Flue's own schema rejects
 * it. Throws when the catalog read fails.
 */
async function withVettedStack(
  request: Request,
  message: Record<string, unknown>,
  vet: (entries: readonly unknown[]) => Promise<StackProduct[]>,
): Promise<Request | null> {
  const initialData = message.initialData;
  if (typeof initialData !== 'object' || initialData === null) return null;
  const stack = (initialData as { stack?: unknown }).stack;
  if (!Array.isArray(stack)) return null;
  const vetted = await vet(stack);
  const body = JSON.stringify({ ...message, initialData: { ...initialData, stack: vetted } });
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  return new Request(request.url, { method: request.method, headers, body });
}

const sendGateRecordToPosthog = (env: PosthogCaptureEnv, record: GateRecord) =>
  capturePosthogEvent(env, CHAT_GATE_EVENT, gateEventProperties(record));

/** The refusal body. Flue's error envelope, so clients parse one shape. */
export function refusalBody(reason: RefusalReason, limits: ChatLimits = CHAT_LIMITS) {
  return {
    error: {
      type: 'message_refused',
      message: refusalMessage(reason, limits),
      details: 'The message was not delivered to the agent.',
      meta: { reason },
    },
  };
}

/**
 * Count the user questions in a conversation by reading its snapshot from the agent router
 * (`GET /:id`, Flue's `view=history` default). A conversation that does not exist yet is a 404
 * and holds zero. Any other failure returns `null`, and the guard lets the message through
 * rather than refuse on a count it could not make.
 */
export function countTurnsFromRouter(router: AgentRouterLike) {
  return async (c: Context, conversationId: string): Promise<number | null> => {
    let res: Response;
    try {
      res = await router.request(
        `/${encodeURIComponent(conversationId)}`,
        { method: 'GET' },
        c.env,
        executionCtxOf(c),
      );
    } catch {
      return null;
    }
    if (res.status === 404) {
      discardResponseBody(res);
      return 0;
    }
    if (!res.ok) {
      discardResponseBody(res);
      return null;
    }
    try {
      const snapshot = (await res.json()) as { messages?: unknown };
      if (!Array.isArray(snapshot.messages)) return null;
      return snapshot.messages.filter(
        (m) => typeof m === 'object' && m !== null && (m as { role?: unknown }).role === 'user',
      ).length;
    } catch {
      return null;
    }
  };
}

function executionCtxOf(c: Context): Context['executionCtx'] | undefined {
  try {
    return c.executionCtx;
  } catch {
    // Hono throws when the request carries no execution context (unit tests).
    return undefined;
  }
}

function hand(c: Context, promise: Promise<void>): void {
  const ctx = executionCtxOf(c);
  if (ctx) ctx.waitUntil(promise);
  else void promise;
}

async function submissionIdOf(res: Response): Promise<string | null> {
  if (res.status !== 202) return null;
  try {
    const body = (await res.clone().json()) as { submissionId?: unknown };
    return typeof body.submissionId === 'string' ? body.submissionId : null;
  } catch {
    return null;
  }
}

/** Mount with `app.use('<mount>/:id', chatGuard(...))`, before `app.route('<mount>', ...)`. */
export function chatGuard(
  options: ChatGuardOptions,
): MiddlewareHandler<{ Bindings: ChatGuardEnv }> {
  const limits = options.limits ?? CHAT_LIMITS;
  const gateConfig = options.gate ?? GATE_CONFIG;
  const sendGateRecord = options.sendGateRecord ?? sendGateRecordToPosthog;
  const vet = options.vetStack ?? vetStackFromD1;

  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const conversationId = c.req.param('id');
    if (!conversationId) return next();

    let parsed: unknown;
    try {
      parsed = JSON.parse(await c.req.raw.clone().text());
    } catch {
      return next();
    }
    if (typeof parsed !== 'object' || parsed === null) return next();
    const message = parsed as Record<string, unknown> & {
      kind?: unknown;
      body?: unknown;
      attachments?: unknown;
    };
    /** Swap in the request with the vetted list. `false` when the catalog read failed. */
    const vetRequest = async (): Promise<boolean> => {
      try {
        const vetted = await withVettedStack(c.req.raw, message, (entries) => vet(c.env, entries));
        if (vetted) c.req.raw = vetted;
        return true;
      } catch (err) {
        console.warn('[agent] the software list could not be checked', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    };

    const record = (fields: Omit<GateRecord, 'conversationId'>) =>
      hand(c, sendGateRecord(c.env, { conversationId, ...fields }));
    const refuse = (
      reason: RefusalReason,
      context: { messageChars: number; priorTurns: number | null; gate: GateResult | null },
    ) => {
      record({
        submissionId: null,
        outcome: 'refused',
        refusalReason: reason,
        httpStatus: 422,
        ...context,
      });
      return c.json(refusalBody(reason, limits), 422, {
        [GATE_USAGE_HEADER]: JSON.stringify(gateUsageOf(context.gate)),
      });
    };

    const text = typeof message.body === 'string' ? message.body : '';
    const messageChars = Array.from(text).length;

    const hasAttachments = Array.isArray(message.attachments) && message.attachments.length > 0;
    if (message.kind !== 'user' || hasAttachments) {
      return refuse('unsupported_message', { messageChars, priorTurns: null, gate: null });
    }
    if (typeof message.body !== 'string') {
      if (!(await vetRequest())) return c.json(softwareListUnavailableBody(), 503);
      return next();
    }

    if (messageChars > limits.maxMessageChars) {
      return refuse('message_too_long', { messageChars, priorTurns: null, gate: null });
    }

    const priorTurns = await options.countTurns(c, conversationId);
    if (priorTurns !== null && priorTurns >= limits.maxTurns) {
      return refuse('too_many_turns', { messageChars, priorTurns, gate: null });
    }

    if (!(await vetRequest())) {
      record({
        submissionId: null,
        outcome: 'rejected',
        refusalReason: null,
        httpStatus: 503,
        messageChars,
        priorTurns,
        gate: null,
      });
      return c.json(softwareListUnavailableBody(), 503, {
        [GATE_USAGE_HEADER]: JSON.stringify(gateUsageOf(null)),
      });
    }

    const gate = await runGate(c.env.AI as GateAiBinding, text, {
      gatewayId: options.gatewayId,
      config: gateConfig,
    });
    if (!gateAllows(gate)) {
      return refuse(gate.reason ?? 'off_topic', { messageChars, priorTurns, gate });
    }

    await next();
    // A copy, because a response from a Durable Object stub has immutable headers.
    const res = new Response(c.res.body, c.res);
    res.headers.set(GATE_USAGE_HEADER, JSON.stringify(gateUsageOf(gate)));
    c.res = res;
    const submissionId = await submissionIdOf(c.res);
    record({
      submissionId,
      outcome: submissionId === null ? 'rejected' : 'admitted',
      refusalReason: null,
      httpStatus: c.res.status,
      messageChars,
      priorTurns,
      gate,
    });
  };
}
