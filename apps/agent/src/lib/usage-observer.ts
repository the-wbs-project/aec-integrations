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
 */

import { observe, type FlueEvent, type FlueEventContext } from '@flue/runtime';

import { capturePosthogEvent, type PosthogCaptureEnv } from './posthog-capture';
import {
  CHAT_QUESTION_EVENT,
  createUsageCollector,
  questionEventProperties,
  type QuestionUsageRecord,
} from './usage-record';

export type UsageSender = (env: PosthogCaptureEnv, record: QuestionUsageRecord) => Promise<void>;

/** Default sender: one `chat_question_settled` event. */
export const sendQuestionRecord: UsageSender = (env, record) =>
  capturePosthogEvent(env, CHAT_QUESTION_EVENT, questionEventProperties(record));

/** The subscriber, separated from `observe()` so a test can drive it with recorded events. */
export function createUsageSubscriber(
  send: UsageSender = sendQuestionRecord,
): (event: FlueEvent, ctx: Pick<FlueEventContext, 'env'>) => Promise<void> | undefined {
  const collector = createUsageCollector();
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
  observe(createUsageSubscriber());
}
