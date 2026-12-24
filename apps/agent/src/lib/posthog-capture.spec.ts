import { afterEach, describe, expect, it, vi } from 'vitest';

import { capturePosthogEvent } from './posthog-capture';

const ENV = {
  POSTHOG_HOST: 'https://us.i.posthog.com/',
  POSTHOG_PROJECT_KEY: 'phc_test',
  ENV: 'preview',
  COMMIT_SHA: 'abc123',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('capturePosthogEvent', () => {
  it('sends nothing without a project key', async () => {
    const fetcher = vi.fn();
    await capturePosthogEvent({ POSTHOG_HOST: ENV.POSTHOG_HOST }, 'e', {}, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('posts one personless event to the single-event intake', async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    await capturePosthogEvent(ENV, 'chat_question_settled', { cost_usd: 0.05 }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://us.i.posthog.com/i/v0/e/');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      api_key: 'phc_test',
      event: 'chat_question_settled',
      distinct_id: 'aeci-agent',
      properties: {
        cost_usd: 0.05,
        $process_person_profile: false,
        app: 'aeci',
        service: 'aeci-agent',
        env: 'preview',
        version: 'abc123',
      },
    });
  });

  it('releases the response body it never reads', async () => {
    const res = new Response('{}', { status: 200 });
    const cancel = vi.spyOn(res.body!, 'cancel');
    await capturePosthogEvent(ENV, 'e', {}, () => Promise.resolve(res));
    expect(cancel).toHaveBeenCalled();
  });

  it('warns and resolves on an HTTP error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      capturePosthogEvent(ENV, 'e', {}, () => Promise.resolve(new Response('no', { status: 500 }))),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 500'));
  });

  it('warns and resolves when the send throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      capturePosthogEvent(ENV, 'e', {}, () => Promise.reject(new TypeError('network'))),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
