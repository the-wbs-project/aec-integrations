/**
 * Sends each question's usage record to PostHog (AECI-2492). Registered once from `src/app.ts`.
 *
 * ── Where this runs ────────────────────────────────────────────────────────────────────────
 * Flue's `observe()` is isolate-scoped. On Cloudflare each conversation runs in its own Durable
 * Object, and a subscriber registered at `app.ts` module scope runs in each of those isolates
 * (`@flue/runtime` 2.3.1, `docs/guide/observability.md`). So every conversation's Durable Object
 * builds and sends its own records.
 *
 * ── Why returning the promise is enough ────────────────────────────────────────────────────
 * A subscriber's returned promise is not awaited, so the send never delays the answer. Flue keeps
 * it in an in-flight set and hands that set to the Durable Object's `ctx.waitUntil` at each
 * invocation boundary (`drainGlobalEventDeliveries` in the installed
 * `dist/agent-coordinator-*.mjs`), so the send is not torn down when the response settles. The
 * record is sent after `submission_settled`, which is after the answer is complete.
 *
 * `capturePosthogEvent` never rejects, so a failed send is one `console.warn` and nothing else.
 *
 * ── The same numbers on the test page (AECI-2556, AECI-2667) ───────────────────────────────
 * The registered subscriber folds into one isolate-wide collector, {@link usageCollector}. The
 * agent's `useResponseFinish` hook calls {@link currentAnswerUsage} with Flue's `response.usage`.
 * That writes the durable figure into the collector's open entry for its conversation
 * (`adoptResponseUsage`) and returns the entry as `metadata.usage`. The PostHog record is
 * finished from the same entry a moment later, at `submission_settled`, so both carry the same
 * tokens and cost. One Durable Object is one conversation, so the hook and the subscriber run in
 * the same isolate.
 *
 * If the object was evicted mid-answer, the new isolate's collector saw only the later events.
 * Flue rebuilds `response.usage` from durable records on resume, so the answer's own model calls
 * are still counted in full. A compaction call before the restart, the model call count and the
 * latency may be short. The entry then says `complete: false`, the record says
 * `usage_complete: false`, and the page shows the cost as a floor, not as final. If the isolate
 * saw no event of the answer at all, there is no entry and the page says the cost is not
 * available.
 */

import { observe, type FlueEvent, type FlueEventContext, type PromptUsage } from '@flue/runtime';

import { capturePosthogEvent, type PosthogCaptureEnv } from './posthog-capture';
import {
  adoptResponseUsage,
  answerUsageOf,
  CHAT_QUESTION_EVENT,
  createUsageCollector,
  questionEventProperties,
  type AnswerUsage,
  type QuestionUsageRecord,
} from './usage-record';

export type UsageSender = (env: PosthogCaptureEnv, record: QuestionUsageRecord) => Promise<void>;

/** Default sender: one `chat_question_settled` event. */
export const sendQuestionRecord: UsageSender = (env, record) =>
  capturePosthogEvent(env, CHAT_QUESTION_EVENT, questionEventProperties(record));

type UsageCollector = ReturnType<typeof createUsageCollector>;

/** The isolate's collector. The registered subscriber feeds it and the agent reads it. */
const usageCollector: UsageCollector = createUsageCollector();

/**
 * The answer in progress in this conversation, for the test page. `responseUsage` is the
 * `response.usage` Flue hands to `useResponseFinish`. It is written into the open entry, so the
 * PostHog record finished from that entry matches. `undefined` when the subscriber has seen no
 * event for the answer in this isolate.
 */
export function currentAnswerUsage(
  conversationId: string,
  responseUsage: PromptUsage | undefined,
  collector: UsageCollector = usageCollector,
): AnswerUsage | undefined {
  const acc = collector.peek(conversationId);
  if (!acc) return undefined;
  if (responseUsage) adoptResponseUsage(acc, responseUsage);
  return answerUsageOf(acc);
}

/** The subscriber, separated from `observe()` so a test can drive it with recorded events. */
export function createUsageSubscriber(
  send: UsageSender = sendQuestionRecord,
  collector: UsageCollector = createUsageCollector(),
): (event: FlueEvent, ctx: Pick<FlueEventContext, 'env'>) => Promise<void> | undefined {
  return (event, ctx) => {
    const record = collector.push(event);
    if (!record) return undefined;
    return send(ctx.env as PosthogCaptureEnv, record);
  };
}

let registered = false;

/** Register the subscriber once per isolate. Safe to call more than once. */
export function registerUsageObserver(): void {
  if (registered) return;
  registered = true;
  observe(createUsageSubscriber(sendQuestionRecord, usageCollector));
}
