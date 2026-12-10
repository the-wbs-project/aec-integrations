/**
 * The dry driver: the real agent, the real tools, a fake model. Spends nothing.
 *
 * - **Agent.** `CatalogClaude` from `src/agents/catalog.ts`, run in process by
 *   Flue's `start()` (Flue eval guide, "Write an eval in-process").
 * - **Model.** pi-ai's faux provider, registered under the provider id
 *   `cloudflare` with the model id the agent asks for, so the agent's own
 *   `useModel()` specifier resolves to it. Flue's provider reference lists "a
 *   faux provider's `.provider` in tests" as a supported registration.
 * - **Tools.** The registered catalog tools, over an empty migrated D1 shim and
 *   a stub API Worker that finds every slug it is asked for. No network.
 * - **Usage.** Flue's `turn` events, read with `observe()`. The faux provider
 *   estimates tokens from text length and reports zero dollars. `cost.ts`
 *   prices the tokens.
 *
 * One process holds one Flue runtime, so a test file creates one driver and
 * switches behaviour with {@link DryDriver.setBehaviour}.
 */
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { init, observe } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { env } from 'cloudflare:workers';

import { CatalogClaude } from '../../agents/catalog';
import { BINDING_MODEL_ID } from '../../model';
import { makeApiStub } from '../../test/api-stub';
import { makeShimDb } from '../../test/d1';
import { sumUsage, toUsage } from '../sources';
import type { EvalCase, TurnTrace, Usage } from '../types';
import { errorMessage, type Driver } from './driver';
import { dryTurnSteps, type DryBehaviour } from './dry-script';
import { ToolTraceCollector } from './trace';

/** The stub API Worker: every product and pair exists, with its slug as its name. */
function stubApi() {
  return makeApiStub((path) => {
    const pair = /^\/api\/products\/([^/]+)\/integrations\/([^/]+)$/.exec(path);
    if (pair) {
      const [, a, b] = pair.map(decodeURIComponent);
      return {
        status: 200,
        body: { product: { slug: a, name: a }, other: { slug: b, name: b }, mechanisms: [] },
      };
    }
    const product = /^\/api\/products\/([^/]+)$/.exec(path);
    if (product) {
      const slug = decodeURIComponent(product[1]!);
      return { status: 200, body: { slug, name: slug } };
    }
    const vendor = /^\/api\/vendors\/([^/]+)$/.exec(path);
    if (vendor) {
      const slug = decodeURIComponent(vendor[1]!);
      return { status: 200, body: { slug, company_name: slug } };
    }
    return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
  });
}

export class DryDriver implements Driver {
  readonly name = 'dry (faux model, real agent and tools, stub data)';
  private behaviour: DryBehaviour = 'ideal';
  private readonly usageBySubmission = new Map<string, Usage[]>();
  private readonly unobserve: () => void;

  private constructor(
    private readonly faux: ReturnType<typeof fauxProvider>,
    private readonly stop: () => Promise<void>,
    private readonly disposeDb: () => void,
  ) {
    // Flue's `turn` event carries the usage of one model call, stamped with the
    // submission it served. A turn's usage is the sum over its submission.
    this.unobserve = observe((event) => {
      if (event.type !== 'turn' || !event.submissionId) return;
      const usage = toUsage(event.response?.usage);
      if (usage) this.recordUsage(event.submissionId, usage);
    });
  }

  static async create(): Promise<DryDriver> {
    const shim = makeShimDb();
    // `env` is the `cloudflare:workers` stub the vitest configs alias in. The
    // agent reads its bindings from it when a conversation starts.
    Object.assign(env as unknown as Record<string, unknown>, {
      DB: shim.db,
      API: stubApi().fetcher,
    });
    const faux = fauxProvider({
      provider: 'cloudflare',
      models: [
        { id: BINDING_MODEL_ID, reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
      ],
    });
    const flue = await start({ agents: [CatalogClaude], providers: [faux.provider], env: {} });
    return new DryDriver(
      faux,
      () => flue.stop(),
      () => shim.dispose(),
    );
  }

  setBehaviour(behaviour: DryBehaviour): void {
    this.behaviour = behaviour;
  }

  private recordUsage(submissionId: string, usage: Usage): void {
    const list = this.usageBySubmission.get(submissionId) ?? [];
    list.push(usage);
    this.usageBySubmission.set(submissionId, list);
  }

  async converse(testCase: EvalCase): Promise<TurnTrace[]> {
    const agent = init(CatalogClaude);
    const traces: TurnTrace[] = [];
    for (const turn of testCase.turns) {
      let collector: ToolTraceCollector | undefined;
      const started = Date.now();
      this.faux.setResponses(dryTurnSteps(testCase, turn, this.behaviour));
      try {
        const receipt = await agent.dispatch(turn.user);
        collector = new ToolTraceCollector(receipt.submissionId);
        const reply = await agent.read(receipt, { onEvent: collector.onChunk });
        traces.push({
          user: turn.user,
          text: reply.text,
          tools: collector.tools(),
          data: reply.data,
          ...(reply.metadata ? { metadata: reply.metadata } : {}),
          usage: sumUsage(this.usageBySubmission.get(receipt.submissionId) ?? []),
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
      }
    }
    return traces;
  }

  async close(): Promise<void> {
    this.unobserve();
    await this.stop();
    this.disposeDb();
  }
}
