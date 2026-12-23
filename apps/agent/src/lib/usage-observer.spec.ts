import type { FlueEvent } from '@flue/runtime';
import { describe, expect, it, vi } from 'vitest';

import { createUsageSubscriber, currentAnswerUsage } from './usage-observer';
import { createUsageCollector } from './usage-record';

function ev(type: string, extra: Record<string, unknown> = {}): FlueEvent {
  return {
    v: 3,
    eventIndex: 0,
    timestamp: '2026-12-10T12:00:00.000Z',
    instanceId: 'web-1',
    submissionId: 'sub_01',
    type,
    ...extra,
  } as unknown as FlueEvent;
}

describe('createUsageSubscriber', () => {
  it('sends one record when the submission settles, and returns the send for Flue to keep alive', async () => {
    const send = vi.fn(() => Promise.resolve());
    const subscriber = createUsageSubscriber(send);
    const env = { POSTHOG_PROJECT_KEY: 'phc_x', POSTHOG_HOST: 'https://us.i.posthog.com' };

    expect(subscriber(ev('submission_queued', { kind: 'direct' }), { env })).toBeUndefined();
    const delivery = subscriber(ev('submission_settled', { outcome: 'completed' }), { env });

    expect(delivery).toBeInstanceOf(Promise);
    await delivery;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ submissionId: 'sub_01', conversationId: 'web-1' }),
    );
  });

  it('sends nothing for events outside a settled submission', () => {
    const send = vi.fn(() => Promise.resolve());
    const subscriber = createUsageSubscriber(send);
    subscriber(ev('turn_start', { turnId: 't', purpose: 'agent' }), { env: {} });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('currentAnswerUsage (AECI-2556)', () => {
  it('reads the answer in progress from the collector the PostHog sender folds into', async () => {
    const collector = createUsageCollector();
    const send = vi.fn(() => Promise.resolve());
    const subscriber = createUsageSubscriber(send, collector);
    const turn = ev('turn', {
      turnId: 't1',
      purpose: 'agent',
      durationMs: 10,
      isError: false,
      request: {
        providerId: 'cloudflare',
        providerName: 'cloudflare',
        requestedModel: 'anthropic/claude-opus-5.5',
        api: 'x',
        reasoningLevel: 'high',
      },
      response: {
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0.0004, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.0014 },
        },
      },
    });
    subscriber(ev('submission_queued', { kind: 'direct' }), { env: {} });
    subscriber(turn, { env: {} });

    const page = currentAnswerUsage('web-1', undefined, collector);
    expect(page).toMatchObject({
      submissionId: 'sub_01',
      model: 'anthropic/claude-opus-5.5',
      effort: 'high',
      tokens: { input: 100, output: 50 },
      costUsd: { total: 0.0014 },
    });

    await subscriber(ev('submission_settled', { outcome: 'completed' }), { env: {} });
    const [, record] = send.mock.calls[0] as unknown as [unknown, { costUsd: unknown }];
    expect(record.costUsd).toEqual(page!.costUsd);
    expect(currentAnswerUsage('web-1', undefined, collector)).toBeUndefined();
  });

  it('is undefined for a conversation the isolate has seen nothing of', () => {
    expect(currentAnswerUsage('never-seen', undefined, createUsageCollector())).toBeUndefined();
  });

  it("writes Flue's response.usage into the entry, so the PostHog record matches the page (AECI-2667)", async () => {
    // After a restart: the isolate sees the second attempt and no answer step yet.
    const collector = createUsageCollector();
    const send = vi.fn(() => Promise.resolve());
    const subscriber = createUsageSubscriber(send, collector);
    subscriber(ev('submission_running', { kind: 'direct', attemptCount: 2, maxAttempts: 3 }), {
      env: {},
    });
    const responseUsage = {
      input: 900,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 940,
      cost: { input: 0.0018, output: 0.0004, cacheRead: 0, cacheWrite: 0, total: 0.0022 },
    };

    const page = currentAnswerUsage('web-1', responseUsage, collector);
    expect(page).toMatchObject({
      tokens: { input: 900, output: 40, total: 940 },
      costUsd: { total: 0.0022 },
      complete: false,
    });

    await subscriber(ev('submission_settled', { outcome: 'completed' }), { env: {} });
    const [, record] = send.mock.calls[0] as unknown as [
      unknown,
      { costUsd: unknown; tokens: unknown; usageComplete: unknown },
    ];
    expect(record.costUsd).toEqual(page!.costUsd);
    expect(record.tokens).toEqual(page!.tokens);
    expect(record.usageComplete).toBe(false);
  });
});
