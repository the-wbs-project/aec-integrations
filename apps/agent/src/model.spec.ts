import { createModels } from '@earendil-works/pi-ai';
import * as fluePrivate from '@flue/runtime/internal';
import { describe, expect, it } from 'vitest';
import { aiGatewayOptions } from './lib/gateway';

import {
  BINDING_MODEL_ID,
  CATALOG_MODEL_ID,
  CHAT_MODEL_KEYS,
  CHAT_MODELS,
  DEFAULT_CHAT_MODEL,
  DEFAULT_MODEL_EFFORT,
  MODEL_SPECIFIER,
  OPUS_BINDING_MODEL_ID,
  OPUS_CATALOG_MODEL_ID,
  catalogModelProvider,
  conversationModel,
  modelEffort,
} from './model';

/**
 * What Flue will do with the one model, proven without a live call.
 *
 * The binding is a recorder. It captures the arguments of `env.AI.run()` and
 * answers 400, so the stream ends straight after the request is built. No
 * request leaves the process, and nothing reaches Cloudflare or Anthropic.
 *
 * The stream runs through pi-ai's own `Models` registry, the same registry
 * class Flue resolves specifiers against. That is what folds the system prompt
 * and the tools into the request, as a Flue turn does.
 */

type RunCall = { id: string; body: Record<string, unknown>; options: Record<string, unknown> };

function recordingBinding() {
  const calls: RunCall[] = [];
  const binding = {
    run(id: string, body: Record<string, unknown>, options: Record<string, unknown> = {}) {
      calls.push({ id, body, options });
      return Promise.resolve(
        new Response('{"type":"error","error":{"type":"invalid_request_error","message":"stub"}}', {
          status: 400,
        }),
      );
    },
  };
  return { binding, calls };
}

function registry() {
  const { binding, calls } = recordingBinding();
  const models = createModels();
  models.setProvider(
    catalogModelProvider({ binding, gateway: aiGatewayOptions('aeci-agent-spike') }),
  );
  return { models, calls };
}

/** Split `cloudflare/<model id>` the way Flue does: at the first `/`. */
function resolve(models: ReturnType<typeof registry>['models'], specifier: string) {
  const slash = specifier.indexOf('/');
  return models.getModel(specifier.slice(0, slash), specifier.slice(slash + 1));
}

/** Drive one turn and return the single recorded `run()` call. */
async function oneTurn(
  effort: 'low' | 'medium' | 'high' = 'low',
  specifier: string = MODEL_SPECIFIER,
): Promise<RunCall> {
  const { models, calls } = registry();
  const model = resolve(models, specifier);
  if (!model) throw new Error('model did not resolve');
  const stream = models.streamSimple(
    model,
    {
      systemPrompt: 'You answer questions about the AECi catalog.',
      messages: [{ role: 'user', content: 'Does Procore integrate with Sage?', timestamp: 0 }],
      tools: [
        {
          name: 'find_products',
          description: 'Find products.',
          parameters: { type: 'object', properties: {} },
        },
      ],
    } as Parameters<typeof models.streamSimple>[1],
    { reasoning: effort, sessionId: 'conversation-1' },
  );
  for await (const event of stream) {
    if (event.type === 'error' || event.type === 'done') break;
  }
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

describe('the model specifier', () => {
  it('names Sonnet 5.5 on the cloudflare binding provider, with dots', () => {
    expect(MODEL_SPECIFIER).toBe('cloudflare/anthropic/claude-sonnet-5.5');
    expect(BINDING_MODEL_ID).toBe('anthropic/claude-sonnet-5.5');
    expect(CATALOG_MODEL_ID).toBe('anthropic/claude-sonnet-5-5');
  });

  it('resolves with real catalog metadata, not the zero-metadata fallback', () => {
    // Guards: an id the catalog does not know resolves anyway, with cost 0,
    // contextWindow 0 and reasoning false. That is what Flue 2.1.0 did for
    // Sonnet 5.5, and it is silent apart from one console warning.
    const { models } = registry();
    const model = resolve(models, MODEL_SPECIFIER);
    expect(model).toBeDefined();
    expect(model!.id).toBe(BINDING_MODEL_ID);
    expect(model!.cost.input).toBeGreaterThan(0);
    expect(model!.cost.output).toBeGreaterThan(0);
    expect(model!.cost).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(model!.contextWindow).toBe(1_000_000);
    expect(model!.reasoning).toBe(true);
  });

  it("resolves the same way through Flue's own registry", () => {
    // Flue keeps a module-scoped pi-ai registry and resolves `useModel()`
    // specifiers against it. `@flue/runtime/internal` exposes both halves.
    const { binding } = recordingBinding();
    fluePrivate.setProvider(
      catalogModelProvider({ binding, gateway: aiGatewayOptions('aeci-agent-spike') }),
    );
    const model = fluePrivate.resolveModel(MODEL_SPECIFIER);
    expect(model.id).toBe(BINDING_MODEL_ID);
    expect(model.cost.input).toBeGreaterThan(0);
    expect(model.contextWindow).toBe(1_000_000);
  });

  it('carries exactly the dashed catalog entry, under the dotted id', () => {
    const { models } = registry();
    const dotted = resolve(models, `cloudflare/${BINDING_MODEL_ID}`)!;
    const dashed = resolve(models, `cloudflare/${CATALOG_MODEL_ID}`)!;
    expect({ ...dotted, id: dashed.id }).toEqual(dashed);
  });
});

describe('the request the binding receives', () => {
  it('passes the dotted Cloudflare id to env.AI.run()', async () => {
    const call = await oneTurn();
    expect(call.id).toBe('anthropic/claude-sonnet-5.5');
  });

  it('routes through the named gateway and skips its response cache', async () => {
    const call = await oneTurn();
    expect(call.options['gateway']).toEqual({ id: 'aeci-agent-spike', skipCache: true });
  });

  it('turns prompt caching on for the tools and the conversation prefix', async () => {
    // Guards: the binding provider defaults to no cache markers at all. The
    // gateway path flattens `system` to a plain string, so it carries no
    // marker of its own; it is cached as part of the prefix before the
    // message marker (Anthropic's prefix order is tools, system, messages).
    const call = await oneTurn();
    const tools = call.body['tools'] as { cache_control?: unknown }[];
    expect(tools.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
    expect(call.body['system']).toBe('You answer questions about the AECi catalog.');
    const messages = call.body['messages'] as { content: { cache_control?: unknown }[] }[];
    expect(messages.at(-1)?.content.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
  });

  it.each(['low', 'medium', 'high'] as const)('sends effort %s as asked', async (effort) => {
    const call = await oneTurn(effort);
    expect(call.body['output_config']).toEqual({ effort });
    expect(call.body['thinking']).toMatchObject({ type: 'adaptive' });
  });
});

describe('modelEffort', () => {
  it('starts at low (plan question 12)', () => {
    expect(DEFAULT_MODEL_EFFORT).toBe('low');
    expect(modelEffort(undefined)).toBe('low');
  });

  it.each(['low', 'medium', 'high'])('accepts %s', (value) => {
    expect(modelEffort(value)).toBe(value);
  });

  it.each(['', 'off', 'xhigh', 'LOW', 'max'])('falls back to low for %j', (value) => {
    expect(modelEffort(value)).toBe('low');
  });
});

describe('Opus 5.5, the comparison model (AECI-2557)', () => {
  it('is in the allow-list with exactly Sonnet, and Sonnet is the default', () => {
    expect(Object.keys(CHAT_MODELS).sort()).toEqual(['opus', 'sonnet']);
    expect([...CHAT_MODEL_KEYS]).toEqual(['sonnet', 'opus']);
    expect(DEFAULT_CHAT_MODEL).toBe('sonnet');
    expect(CHAT_MODELS.sonnet.specifier).toBe(MODEL_SPECIFIER);
  });

  it("names Cloudflare's binding id with dots and pi-ai's catalog id with dashes", () => {
    // Cloudflare's model page, developers.cloudflare.com/ai/models/anthropic/claude-opus-5.5/.
    expect(OPUS_BINDING_MODEL_ID).toBe('anthropic/claude-opus-5.5');
    expect(OPUS_CATALOG_MODEL_ID).toBe('anthropic/claude-opus-5-5');
    expect(CHAT_MODELS.opus.specifier).toBe('cloudflare/anthropic/claude-opus-5.5');
  });

  it('has a catalog entry, so it resolves with real cost and context window', () => {
    const { models } = registry();
    const catalogEntry = resolve(models, `cloudflare/${OPUS_CATALOG_MODEL_ID}`);
    expect(catalogEntry?.id).toBe(OPUS_CATALOG_MODEL_ID);
    const model = resolve(models, CHAT_MODELS.opus.specifier);
    expect(model?.id).toBe(OPUS_BINDING_MODEL_ID);
    expect(model!.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(model!.contextWindow).toBe(1_000_000);
    expect(model!.reasoning).toBe(true);
    expect({ ...model!, id: catalogEntry!.id }).toEqual(catalogEntry);
  });

  it("resolves through Flue's own registry", () => {
    const { binding } = recordingBinding();
    fluePrivate.setProvider(
      catalogModelProvider({ binding, gateway: aiGatewayOptions('aeci-agent-spike') }),
    );
    expect(fluePrivate.resolveModel(CHAT_MODELS.opus.specifier).id).toBe(OPUS_BINDING_MODEL_ID);
  });

  it('sends the dotted Opus id, the gateway and the effort to env.AI.run()', async () => {
    const call = await oneTurn('medium', CHAT_MODELS.opus.specifier);
    expect(call.id).toBe('anthropic/claude-opus-5.5');
    expect(call.options['gateway']).toEqual({ id: 'aeci-agent-spike', skipCache: true });
    expect(call.body['output_config']).toEqual({ effort: 'medium' });
  });
});

describe('conversationModel (AECI-2557)', () => {
  it('is Sonnet at the MODEL_EFFORT var when the conversation names nothing', () => {
    expect(conversationModel(undefined, 'medium')).toEqual({
      key: 'sonnet',
      model: CHAT_MODELS.sonnet,
      effort: 'medium',
    });
    expect(conversationModel({}, undefined).effort).toBe('low');
  });

  it('takes the model and effort the conversation was created with', () => {
    expect(conversationModel({ model: 'opus', effort: 'high' }, 'low')).toEqual({
      key: 'opus',
      model: CHAT_MODELS.opus,
      effort: 'high',
    });
  });
});
