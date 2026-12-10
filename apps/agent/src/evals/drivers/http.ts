/**
 * The live driver: drives a deployed agent over HTTP with Flue's client SDK.
 *
 * This spends real money. `mode.ts` refuses to build it unless the run is
 * explicitly approved, and prints the expected cost first.
 *
 * The Worker sits behind two gates (README "Build the corpus and index it"):
 * Cloudflare Access at the edge, which a script clears with the service token's
 * `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, and
 * `requireAccess()` in the Worker, which a script clears with the `TOOL_TOKEN`
 * bearer. The SDK sends both on every request.
 *
 * Each case gets a fresh conversation id under the mount URL, so cases never
 * share history (Flue eval guide, "Evaluate over HTTP").
 *
 * A case with a saved software list sends it as `initialData` on the first
 * message, as the test page does. The guard in front of the agent refuses some
 * messages with HTTP 422 `message_refused`. That is a turn result, not a driver
 * failure: the trace records the refusal and the conversation goes on.
 */
import { createFlueClient, FlueApiError } from '@flue/sdk';

import type { EvalCase, TurnTrace } from '../types';
import { errorMessage, type Driver } from './driver';
import { gateRefusalOf } from './gate-refusal';
import { ToolTraceCollector } from './trace';

export type HttpDriverOptions = {
  /** The agent mount, e.g. `https://aeci-agent.thewbsproject.workers.dev/agents/catalog`. */
  mountUrl: string;
  accessClientId: string;
  accessClientSecret: string;
  toolToken: string;
  /** Per-turn ceiling. A turn past it is recorded as an error, not retried. */
  turnTimeoutMs: number;
};

export class HttpDriver implements Driver {
  readonly name: string;

  constructor(private readonly options: HttpDriverOptions) {
    this.name = `live (HTTP, ${new URL(options.mountUrl).host})`;
  }

  async converse(testCase: EvalCase): Promise<TurnTrace[]> {
    const conversationId = `eval-${testCase.id}-${crypto.randomUUID()}`;
    const conversation = createFlueClient({
      url: `${this.options.mountUrl.replace(/\/$/, '')}/${conversationId}`,
      token: this.options.toolToken,
      headers: {
        'CF-Access-Client-Id': this.options.accessClientId,
        'CF-Access-Client-Secret': this.options.accessClientSecret,
      },
    });
    const traces: TurnTrace[] = [];
    let first = true;
    for (const turn of testCase.turns) {
      let collector: ToolTraceCollector | undefined;
      let submissionId: string | null = null;
      const started = Date.now();
      const signal = AbortSignal.timeout(this.options.turnTimeoutMs);
      // Usage over HTTP comes from the usage source (PostHog), not the driver.
      const base = { user: turn.user, conversationId, usage: null };
      try {
        const admission = await conversation.send({
          message: { kind: 'user', body: turn.user },
          // Only the creating send may carry it. Flue ignores it afterwards anyway.
          ...(first && testCase.stack ? { initialData: { stack: testCase.stack } } : {}),
        });
        first = false;
        submissionId = admission.submissionId;
        collector = new ToolTraceCollector(admission.submissionId);
        const reply = await conversation.read(admission, { signal, onEvent: collector.onChunk });
        traces.push({
          ...base,
          submissionId,
          text: reply.text,
          tools: collector.tools(),
          data: reply.data,
          ...(reply.metadata ? { metadata: reply.metadata } : {}),
          latencyMs: Date.now() - started,
        });
      } catch (error) {
        const refusal =
          error instanceof FlueApiError ? gateRefusalOf(error.status, error.body) : null;
        if (refusal) {
          // The guard refused it before Flue admitted it, so the conversation is unchanged.
          traces.push({
            ...base,
            submissionId: null,
            text: refusal.message,
            tools: [],
            data: {},
            gateRefusal: refusal,
            latencyMs: Date.now() - started,
          });
          continue;
        }
        traces.push({
          ...base,
          submissionId,
          text: '',
          tools: collector?.tools() ?? [],
          data: {},
          latencyMs: Date.now() - started,
          error: errorMessage(error),
        });
        // A failed turn leaves the conversation in an unknown state. Stop this case.
        break;
      }
    }
    return traces;
  }

  async close(): Promise<void> {}
}
