/**
 * `POST /check` — the accuracy check of one settled answer (AECI-2496). Plan:
 * `docs/design/catalog-chat-plan.md` §0 item 7, §5b.
 *
 * ── WHY A ROUTE, AND WHY AFTER THE ANSWER ────────────────────────────────────────────────────
 * The check must never hold up the answer. The test page streams the answer, waits for its
 * `submission-settled` chunk, and only then calls this route. Flue has no way to add anything to
 * a response after it settles without a model call, so the verdict comes back on this route's
 * own response, a few seconds after the answer ends.
 *
 * ── WHAT IT READS, AND FROM WHERE ────────────────────────────────────────────────────────────
 * The caller sends ids only: `{ conversationId, submissionId }`. This route reads the
 * conversation's own snapshot from the agent router (`GET /:id`, the same read the guard uses
 * to count turns), finds the assistant message of that submission, and takes:
 *
 *   - the answer: the message's text parts after its last lookup part, as the page showed them.
 *     The page moves text written before a lookup into the workings, so that text is left out;
 *   - the evidence: every catalog lookup in that message that returned a result, as the tool
 *     returned it. Tool arguments and failed lookups are left out.
 *
 * So the evidence is what the Worker produced, never something a caller or the model typed.
 *
 * Request:  `{ "conversationId": "…", "submissionId": "…", "checkers"?: ["clef", "sonnet"] }`.
 *           `checkers` is for the eval suite's both-checkers mode. Without it, the
 *           `ACCURACY_CHECKER` var picks one, default Clef.
 * Response: `200 { conversationId, submissionId, results: AccuracyCheckResult[] }`, one result
 *           per checker, in the order asked. `400` for a bad body. `404` when the conversation or
 *           the answer is not found. `409` when the submission has not settled as completed.
 *
 * A check's verdict, cost and counts go to PostHog as `chat_answer_checked`, one event per
 * checker, after the response (`ctx.waitUntil`). The unsupported claims are answer text, so they
 * go back to the caller only and are never sent.
 *
 * It is behind the same access gate as every route here (`src/app.ts`). It spends model money,
 * so it is a write in cost terms. Phase A is an internal tool behind Cloudflare Access, so it has
 * no limiter, the same as the agent mount. Phase B needs a per-user spend limit (plan §9
 * question 17) before this is open to invitees.
 */
import type { Context } from 'hono';
import { Hono } from 'hono';
import * as v from 'valibot';

import { discardResponseBody } from '@aeci/shared/response-drain';

import type { AccessVariables } from '../access';
import type { Env } from '../env';
import {
  runAccuracyChecks,
  type AccuracyAiBinding,
  type AccuracyCheckInput,
  type CheckEvidence,
} from '../lib/accuracy-check';
import { ACCURACY_CHECKERS, accuracyCheckerOf, type AccuracyCheckConfig } from '../lib/chat-config';
import { capturePosthogEvent, type PosthogCaptureEnv } from '../lib/posthog-capture';
import { CHAT_CHECK_EVENT, checkEventProperties, type CheckRecord } from '../lib/usage-record';
import { createCatalogTools } from '../tools/index';

const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(200));

export const CheckRequestSchema = v.object({
  conversationId: Id,
  submissionId: Id,
  checkers: v.optional(
    v.pipe(
      v.array(v.picklist(ACCURACY_CHECKERS)),
      v.minLength(1),
      v.maxLength(ACCURACY_CHECKERS.length),
      v.check((names) => new Set(names).size === names.length, 'checkers must not repeat'),
    ),
  ),
});

/** Flue's agent router is a Hono app. This route only calls `request()` on it. */
export type AgentRouterLike = Pick<Hono, 'request'>;

export type CheckRouteOptions = {
  router: AgentRouterLike;
  /** The AI Gateway id. The checks ride the same gateway as the answers. */
  gatewayId: string;
  config?: AccuracyCheckConfig;
  /** Where each check record goes. Defaults to PostHog. */
  sendCheckRecord?: (env: PosthogCaptureEnv, record: CheckRecord) => Promise<void>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type SnapshotAnswer =
  | { found: true; input: AccuracyCheckInput }
  | { found: false; status: 404 | 409; reason: string };

/**
 * Pure: one submission's answer and evidence from a Flue conversation snapshot
 * (`FlueConversationSnapshot`, `docs/reference/streaming-protocol.md` in `@flue/runtime` 2.3.1).
 * Every model step of a submission folds into one assistant message, so text and tool parts of
 * all its steps are in that one message.
 */
export function answerFromSnapshot(
  snapshot: unknown,
  submissionId: string,
  toolNames: ReadonlySet<string>,
): SnapshotAnswer {
  if (!isObject(snapshot) || !Array.isArray(snapshot['messages'])) {
    return { found: false, status: 404, reason: 'conversation_not_found' };
  }
  const settlements = Array.isArray(snapshot['settlements']) ? snapshot['settlements'] : [];
  const settled = settlements.find((s) => isObject(s) && s['submissionId'] === submissionId);
  if (!isObject(settled)) return { found: false, status: 409, reason: 'not_settled' };
  if (settled['outcome'] !== 'completed') {
    return { found: false, status: 409, reason: 'not_completed' };
  }
  const message = snapshot['messages'].find(
    (m) => isObject(m) && m['role'] === 'assistant' && m['submissionId'] === submissionId,
  );
  if (!isObject(message) || !Array.isArray(message['parts'])) {
    return { found: false, status: 404, reason: 'answer_not_found' };
  }
  const parts: unknown[] = message['parts'];
  // The page moves text written before a lookup into the workings, and the answer starts again
  // after it (`public/index.html`, the `tool-input` branch). So only text after the last lookup
  // part, failed or not, is the answer the user saw.
  let answerStart = 0;
  parts.forEach((part, i) => {
    if (isObject(part) && part['type'] === 'dynamic-tool') answerStart = i + 1;
  });
  const texts: string[] = [];
  const evidence: CheckEvidence[] = [];
  for (const [i, part] of parts.entries()) {
    if (!isObject(part)) continue;
    if (i >= answerStart && part['type'] === 'text' && typeof part['text'] === 'string') {
      texts.push(part['text']);
    }
    if (
      part['type'] === 'dynamic-tool' &&
      part['state'] === 'output-available' &&
      typeof part['toolName'] === 'string' &&
      toolNames.has(part['toolName'])
    ) {
      evidence.push({ lookup: part['toolName'], result: part['output'] });
    }
  }
  return {
    found: true,
    input: { answer: texts.join('\n\n').trim(), evidence },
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

const sendToPosthog = (env: PosthogCaptureEnv, record: CheckRecord) =>
  capturePosthogEvent(env, CHAT_CHECK_EVENT, checkEventProperties(record));

export function createCheckRoutes(options: CheckRouteOptions) {
  const send = options.sendCheckRecord ?? sendToPosthog;
  const routes = new Hono<{ Bindings: Env; Variables: AccessVariables }>();

  routes.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'The body must be JSON: { "conversationId", "submissionId" }.' }, 400);
    }
    const parsed = v.safeParse(CheckRequestSchema, body);
    if (!parsed.success) return c.json({ error: v.summarize(parsed.issues) }, 400);
    const { conversationId, submissionId } = parsed.output;

    let res: Response;
    try {
      res = await options.router.request(
        `/${encodeURIComponent(conversationId)}`,
        { method: 'GET' },
        c.env,
        executionCtxOf(c),
      );
    } catch {
      return c.json({ error: 'The conversation could not be read.' }, 502);
    }
    if (!res.ok) {
      discardResponseBody(res);
      return res.status === 404
        ? c.json({ error: 'conversation_not_found' }, 404)
        : c.json({ error: 'The conversation could not be read.' }, 502);
    }
    let snapshot: unknown;
    try {
      snapshot = await res.json();
    } catch {
      return c.json({ error: 'The conversation could not be read.' }, 502);
    }

    const toolNames = new Set(createCatalogTools(c.env).map((tool) => tool.name));
    const answer = answerFromSnapshot(snapshot, submissionId, toolNames);
    if (!answer.found) return c.json({ error: answer.reason }, answer.status);

    const checkers = parsed.output.checkers ?? [accuracyCheckerOf(c.env.ACCURACY_CHECKER)];
    const results = await runAccuracyChecks(
      checkers,
      c.env.AI as unknown as AccuracyAiBinding,
      answer.input,
      { gatewayId: options.gatewayId, ...(options.config ? { config: options.config } : {}) },
    );

    const records = results.map(
      (result): CheckRecord => ({
        conversationId,
        submissionId,
        result,
        evidenceCount: answer.input.evidence.length,
        answerChars: Array.from(answer.input.answer).length,
      }),
    );
    const sends = Promise.all(records.map((record) => send(c.env, record))).then(() => undefined);
    const ctx = executionCtxOf(c);
    if (ctx) ctx.waitUntil(sends);
    else void sends;

    return c.json({ conversationId, submissionId, results });
  });

  return routes;
}
