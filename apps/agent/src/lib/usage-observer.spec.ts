import type { FlueEvent } from '@flue/runtime';
import { describe, expect, it, vi } from 'vitest';

import { createUsageSubscriber } from './usage-observer';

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
