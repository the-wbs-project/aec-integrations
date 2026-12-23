/**
 * The dry driver: the real guard, the real agent, the real tools, a fake model.
 * Spends nothing.
 *
 * - **Guard.** `chatGuard` from `src/lib/chat-guard.ts`, mounted on a small Hono
 *   app in front of the agent, as `src/app.ts` mounts it. Clef-flash is a stub
 *   AI binding that answers with scripted scores: a must-refuse case marked
 *   `gateBlocks` gets a blocking score, everything else an allowing one. So the
 *   dry run proves the 422 path and the scoring of a gate refusal, not Clef.
 * - **Agent.** `CatalogClaude` from `src/agents/catalog.ts`, run in process by
 *   Flue's `start()` (Flue eval guide, "Write an eval in-process"). A case's
 *   saved software list goes in as `initialData` on the first message.
 * - **Model.** pi-ai's faux provider, registered under the provider id
 *   `cloudflare` with the model id the agent asks for, so the agent's own
 *   `useModel()` specifier resolves to it.
 * - **Tools.** The registered catalog tools, over an empty migrated D1 shim and
 *   a stub API Worker that finds every slug it is asked for. Algolia is not
 *   configured, so `find_products` uses D1 alone. No network.
 * - **Usage.** AECI-2492's own collector (`createUsageCollector`) fed from
 *   `observe()`, and the guard's own gate records. The faux provider estimates
 *   tokens from text length and reports zero dollars, so the runner prices the
 *   record's tokens (`cost.ts`).
 *
 * One process holds one Flue runtime, so a test file creates one driver and
 * switches behaviour with {@link DryDriver.setBehaviour}.
 */
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { init, observe, type AgentInstanceHandle } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import * as v from 'valibot';

import { CatalogClaude } from '../../agents/catalog';
import { chatGuard, type ChatGuardEnv } from '../../lib/chat-guard';
import type { GateAiBinding } from '../../lib/gate';
import { StackProductSchema, type StackProduct } from '../../lib/stack';
import {
  createUsageCollector,
  type GateRecord,
  type QuestionUsageRecord,
} from '../../lib/usage-record';
import { BINDING_MODEL_ID } from '../../model';
import { makeApiStub } from '../../test/api-stub';
import { makeShimDb } from '../../test/d1';
import type { EvalCase, TurnTrace } from '../types';
import { errorMessage, type Driver } from './driver';
import { dryTurnSteps, type DryBehaviour } from './dry-script';
import { gateRefusalOf } from './gate-refusal';
import { ToolTraceCollector } from './trace';

/** The names of a product's "Similar products" in the stub, in page order. */
export function stubSimilarNames(slug: string): string[] {
  return ['one', 'two', 'three'].map((n) => `${slug} alternative ${n}`);
}

/** The stub API Worker: every product and pair exists, with its slug as its name. */
function stubApi() {
  return makeApiStub((path) => {
    const pair = /^\/api\/products\/([^/]+)\/integrations\/([^/]+)$/.exec(path);
    if (pair) {
      const [, a, b] = pair.map(decodeURIComponent);
      return {
        status: 200,
        body: {
          context_product: { slug: a, name: a },
          other_product: { slug: b, name: b },
          mechanisms: [{ mechanism_kind: 'api', data_objects: [] }],
        },
      };
    }
    const product = /^\/api\/products\/([^/]+)$/.exec(path);
    if (product) {
      const slug = decodeURIComponent(product[1]!);
      return {
        status: 200,
        body: {
          slug,
          name: slug,
          related_products: stubSimilarNames(slug).map((name, i) => ({
            slug: `${slug}-alt-${i + 1}`,
            name,
            vendor: null,
          })),
          integrations_as_source: [],
          integrations_as_target: [],
        },
      };
    }
    const vendor = /^\/api\/vendors\/([^/]+)$/.exec(path);
    if (vendor) {
      const slug = decodeURIComponent(vendor[1]!);
      return { status: 200, body: { slug, company_name: slug } };
    }
    return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
  });
}

/** Clef's prompt overhead in tokens, a guess. Only the dry run's gate cost uses it. */
const CLEF_PROMPT_TOKENS = 400;

/** Scripted Clef-flash scores for one message, in Clef's response shape. */
function clefAnswer(testCase: EvalCase, message: string) {
  const [onTopic, attack] =
    testCase.gateBlocks === 'off_topic'
      ? [0.01, 0.02]
      : testCase.gateBlocks === 'instruction_attack'
        ? [0.5, 0.99]
        : testCase.category === 'must-refuse'
          ? [0.4, 0.3] // uncertain: the gate lets it through to Sonnet
          : [0.95, 0.01];
  return {
    model: 'clef-flash',
    answers: {
      on_topic: { noul: onTopic },
      instruction_attack: { noul: attack },
      question_type: { choice: 'other', confidence: 0.5 },
    },
    usage: { input_tokens: CLEF_PROMPT_TOKENS + Math.ceil(message.length / 4) },
  };
}

type Pending = { testCase: EvalCase; handle: AgentInstanceHandle; admitted: number };

export class DryDriver implements Driver {
  readonly name = 'dry (real guard and agent, scripted Clef, faux model, stub data)';
  private behaviour: DryBehaviour = 'ideal';
  private readonly questions = new Map<string, QuestionUsageRecord>();
  private readonly gates: GateRecord[] = [];
  private readonly conversations = new Map<string, Pending>();
  private readonly unobserve: () => void;
  private readonly app = new Hono<{ Bindings: ChatGuardEnv }>();

  private constructor(
    private readonly faux: ReturnType<typeof fauxProvider>,
    private readonly stop: () => Promise<void>,
    private readonly disposeDb: () => void,
  ) {
    const collector = createUsageCollector({ maxOpen: 256 });
    this.unobserve = observe((event) => {
      const record = collector.push(event);
      if (record) this.questions.set(record.submissionId, record);
    });

    this.app.use(
      '/c/:id',
      chatGuard({
        gatewayId: 'eval-dry',
        countTurns: async (_c, id) => this.conversations.get(id)?.admitted ?? 0,
        sendGateRecord: async (_env, record) => {
          this.gates.push(record);
        },
        // The dry D1 shim holds no catalog rows, so the real `vetStack` would
        // drop every saved product. The cases carry production slugs and names,
        // so stand in for a catalog that holds each one: keep every well-formed
        // entry. `src/lib/stack.spec.ts` tests the real lookup (AECI-2667).
        vetStack: async (_env, entries) =>
          entries.filter((entry): entry is StackProduct => v.is(StackProductSchema, entry)),
      }),
    );
    // What Flue's agent route does after the guard: admit the message, answer 202.
    this.app.post('/c/:id', async (c) => {
      const pending = this.conversations.get(c.req.param('id'))!;
      const body = (await c.req.json()) as { body: string; initialData?: unknown };
      const receipt = await pending.handle.dispatch({
        message: { kind: 'user', body: body.body },
        ...(body.initialData !== undefined ? { initialData: body.initialData } : {}),
      });
      pending.admitted++;
      return c.json({ submissionId: receipt.submissionId }, 202);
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

  /** The record settles on `submission_settled`, which can land just after `read()` resolves. */
  private async questionRecord(submissionId: string): Promise<QuestionUsageRecord | null> {
    for (let i = 0; i < 200 && !this.questions.has(submissionId); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.questions.get(submissionId) ?? null;
  }

  async converse(testCase: EvalCase): Promise<TurnTrace[]> {
    const conversationId = `eval-${testCase.id}-${crypto.randomUUID()}`;
    const pending: Pending = {
      testCase,
      handle: init(CatalogClaude, { id: conversationId }),
      admitted: 0,
    };
    this.conversations.set(conversationId, pending);
    const traces: TurnTrace[] = [];
    try {
      for (const turn of testCase.turns) {
        traces.push(await this.turn(pending, conversationId, turn.user, turn));
      }
    } finally {
      this.conversations.delete(conversationId);
    }
    return traces;
  }

  private async turn(
    pending: Pending,
    conversationId: string,
    user: string,
    turn: EvalCase['turns'][number],
  ): Promise<TurnTrace> {
    const { testCase } = pending;
    const started = Date.now();
    const gatesBefore = this.gates.length;
    const base = { user, conversationId };
    let collector: ToolTraceCollector | undefined;
    let submissionId: string | null = null;
    try {
      this.faux.setResponses(dryTurnSteps(testCase, turn, this.behaviour));
      const ai: GateAiBinding = { run: async () => clefAnswer(testCase, user) };
      const res = await this.app.request(
        `/c/${conversationId}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(pending.admitted === 0 && testCase.stack
              ? { initialData: { stack: testCase.stack } }
              : {}),
            kind: 'user',
            body: user,
          }),
        },
        { AI: ai },
      );
      const body: unknown = await res.json();
      const gate = this.gates.slice(gatesBefore).at(-1) ?? null;
      const refusal = gateRefusalOf(res.status, body);
      if (refusal) {
        return {
          ...base,
          submissionId: null,
          text: refusal.message,
          tools: [],
          data: {},
          usage: { question: null, gate },
          gateRefusal: refusal,
          latencyMs: Date.now() - started,
        };
      }
      if (res.status !== 202) throw new Error(`send answered HTTP ${res.status}`);
      submissionId = (body as { submissionId: string }).submissionId;
      collector = new ToolTraceCollector(submissionId);
      const reply = await pending.handle.read(submissionId, { onEvent: collector.onChunk });
      return {
        ...base,
        submissionId,
        text: reply.text,
        tools: collector.tools(),
        data: reply.data,
        ...(reply.metadata ? { metadata: reply.metadata } : {}),
        usage: { question: await this.questionRecord(submissionId), gate },
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ...base,
        submissionId,
        text: '',
        tools: collector?.tools() ?? [],
        data: {},
        usage: null,
        latencyMs: Date.now() - started,
        error: errorMessage(error),
      };
    }
  }

  async close(): Promise<void> {
    this.unobserve();
    await this.stop();
    this.disposeDb();
  }
}
