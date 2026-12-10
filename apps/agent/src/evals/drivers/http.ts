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
 */
import { createFlueClient } from '@flue/sdk';

import type { EvalCase, TurnTrace } from '../types';
import { errorMessage, type Driver } from './driver';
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
    const conversation = createFlueClient({
      url: `${this.options.mountUrl.replace(/\/$/, '')}/eval-${testCase.id}-${crypto.randomUUID()}`,
      token: this.options.toolToken,
      headers: {
        'CF-Access-Client-Id': this.options.accessClientId,
        'CF-Access-Client-Secret': this.options.accessClientSecret,
      },
    });
    const traces: TurnTrace[] = [];
    for (const turn of testCase.turns) {
      let collector: ToolTraceCollector | undefined;
      const started = Date.now();
      const signal = AbortSignal.timeout(this.options.turnTimeoutMs);
      try {
        const admission = await conversation.send({ message: { kind: 'user', body: turn.user } });
        collector = new ToolTraceCollector(admission.submissionId);
        const reply = await conversation.read(admission, { signal, onEvent: collector.onChunk });
        traces.push({
          user: turn.user,
          text: reply.text,
          tools: collector.tools(),
          data: reply.data,
          ...(reply.metadata ? { metadata: reply.metadata } : {}),
          // Usage over HTTP comes from the usage source, not the driver.
          usage: null,
          latencyMs: Date.now() - started,
        });
      } catch (error) {
        traces.push({
          user: turn.user,
          text: '',
          tools: collector?.tools() ?? [],
          data: {},
          usage: null,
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
