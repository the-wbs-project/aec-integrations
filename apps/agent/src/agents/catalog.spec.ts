/**
 * The catalog agent run in process by Flue, on a fake model. Spends nothing.
 *
 * AECI-2557: the model and effort are fixed when the conversation is created. Flue records
 * `initialData` on the creating send and ignores it on every later one, so a second send that
 * names another model cannot switch it. These tests prove that on the real agent function and
 * the real Flue runtime, by reading the model and effort Flue put on every `turn` event.
 *
 * AECI-2556: the answer's usage reaches the response message's metadata, and it equals the
 * record the PostHog subscriber builds from the same events.
 *
 * pi-ai's faux provider stands in for the binding provider. It is registered under the provider
 * id `cloudflare` with both binding ids, so the agent's own specifiers resolve to it.
 */
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { init, observe, type FlueEvent } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { env } from 'cloudflare:workers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerUsageObserver } from '../lib/usage-observer';
import { buildUsageRecord, type AnswerUsage } from '../lib/usage-record';
import { BINDING_MODEL_ID, OPUS_BINDING_MODEL_ID } from '../model';
import { makeApiStub } from '../test/api-stub';
import { makeShimDb } from '../test/d1';
import { CatalogClaude } from './catalog';

const events: FlueEvent[] = [];
let stop: () => Promise<void> = async () => undefined;
let dispose: () => void = () => undefined;
let unobserve: () => void = () => undefined;
let faux: ReturnType<typeof fauxProvider>;

beforeAll(async () => {
  const shim = makeShimDb();
  dispose = () => shim.dispose();
  Object.assign(env as unknown as Record<string, unknown>, {
    DB: shim.db,
    API: makeApiStub(() => ({ status: 404, body: {} })).fetcher,
    MODEL_EFFORT: 'low',
  });
  faux = fauxProvider({
    provider: 'cloudflare',
    models: [
      { id: BINDING_MODEL_ID, reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
      { id: OPUS_BINDING_MODEL_ID, reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
    ],
  });
  // The PostHog sender, as `src/app.ts` registers it. No `POSTHOG_PROJECT_KEY`, so it sends nothing.
  registerUsageObserver();
  unobserve = observe((event) => {
    events.push(event);
  });
  const flue = await start({ agents: [CatalogClaude], providers: [faux.provider], env: {} });
  stop = () => flue.stop();
});

afterAll(async () => {
  unobserve();
  await stop();
  dispose();
});

/** Every agent turn Flue ran for one conversation: the model and effort it asked for. */
function turnsOf(conversationId: string) {
  return events
    .filter((e) => e.type === 'turn' && e.instanceId === conversationId)
    .map((e) => {
      const turn = e as Extract<FlueEvent, { type: 'turn' }>;
      return { model: turn.request.requestedModel, effort: turn.request.reasoningLevel };
    });
}

async function ask(
  handle: ReturnType<typeof init>,
  body: string,
  initialData?: Record<string, unknown>,
) {
  faux.setResponses([fauxAssistantMessage('No record in the catalog.')]);
  const receipt = await handle.dispatch({
    message: { kind: 'user', body },
    ...(initialData ? { initialData } : {}),
  });
  const reply = await handle.read(receipt.submissionId);
  return { submissionId: receipt.submissionId, reply };
}

describe('the model is fixed when the conversation is created (AECI-2557)', () => {
  it('runs on Opus at the chosen effort, and a later send cannot switch it', async () => {
    const id = `spec-opus-${crypto.randomUUID()}`;
    const handle = init(CatalogClaude, { id });
    await ask(handle, 'Does Procore integrate with Sage?', { model: 'opus', effort: 'high' });
    // A second send that names Sonnet and low effort. Flue ignores initialData here.
    await ask(handle, 'And with Viewpoint?', { model: 'sonnet', effort: 'low' });

    const turns = turnsOf(id);
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn).toEqual({ model: OPUS_BINDING_MODEL_ID, effort: 'high' });
    }
  });

  it('runs on Sonnet at the MODEL_EFFORT var when the conversation names nothing', async () => {
    const id = `spec-default-${crypto.randomUUID()}`;
    const handle = init(CatalogClaude, { id });
    await ask(handle, 'Does Procore integrate with Sage?');
    await ask(handle, 'And with Viewpoint?', { model: 'opus', effort: 'high' });

    const turns = turnsOf(id);
    expect(turns).toHaveLength(2);
    for (const turn of turns) expect(turn).toEqual({ model: BINDING_MODEL_ID, effort: 'low' });
  });

  it('rejects a model outside the allow-list on the creating send', async () => {
    const handle = init(CatalogClaude, { id: `spec-bad-${crypto.randomUUID()}` });
    await expect(
      handle.dispatch({
        message: { kind: 'user', body: 'Hello' },
        initialData: { model: 'anthropic/claude-haiku-5.5' },
      }),
    ).rejects.toThrow();
  });
});

describe('the cost the test page receives (AECI-2556)', () => {
  it('puts the same tokens and cost on the answer as the usage record', async () => {
    const id = `spec-usage-${crypto.randomUUID()}`;
    const handle = init(CatalogClaude, { id });
    const { submissionId, reply } = await ask(handle, 'Does Procore integrate with Sage?', {
      model: 'opus',
      effort: 'medium',
    });

    const usage = (reply.metadata as { usage?: AnswerUsage } | undefined)?.usage;
    expect(usage).toBeDefined();
    expect(usage!.submissionId).toBe(submissionId);
    expect(usage!.model).toBe(OPUS_BINDING_MODEL_ID);
    expect(usage!.effort).toBe('medium');
    expect(usage!.modelCalls).toBe(1);
    // AECI-2667: this isolate saw the answer from its first attempt.
    expect(usage!.complete).toBe(true);

    // The record the PostHog subscriber finishes at settlement, from the same events.
    for (let i = 0; i < 200 && !buildUsageRecord(submissionId, events); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const record = buildUsageRecord(submissionId, events)!;
    expect(usage!.tokens).toEqual(record.tokens);
    expect(usage!.costUsd).toEqual(record.costUsd);
    expect(record.usageComplete).toBe(true);
    // The faux model estimates tokens (prompt tokens count as cache writes) and charges $0.
    expect(usage!.tokens.total).toBeGreaterThan(0);
  });
});
