/**
 * AECI-2618: crons and queue consumers in a write freeze.
 *
 * - A cron that would run its job inline skips it and logs, so it does no database work.
 * - A queue-backed cron still sends its message. It waits in the paused queue and runs
 *   after the freeze.
 * - A queue consumer runs nothing and retries the whole batch after the flag's delay, so no
 *   message is acked unprocessed or dropped.
 *
 * `getDb` is mocked to record a call, so any database work the freeze should have stopped
 * shows up here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db/client', () => ({
  getDb: vi.fn(() => {
    throw new Error('getDb reached');
  }),
}));

import { getDb } from './db/client';
import type { Env } from './env';
import { ALGOLIA_SYNC_CRON, MODERATION_CRON, SEARCH_INGEST_CRON } from './lib/cron-schedules';
import { resetWriteFreezeCacheForTests } from './lib/write-freeze';
import { queue, scheduled } from './scheduled';
import { fakeExecutionContext } from './test/helpers';

function frozenKv() {
  return {
    get: vi.fn(async () => '{"reason":"drill","retry_after_seconds":600}'),
  } as unknown as KVNamespace;
}

function env(over: Partial<Env> = {}): Env {
  return { ENV: 'staging', ...over } as unknown as Env;
}

function controller(cron: string) {
  return { cron, scheduledTime: 0, noRetry: vi.fn() } as unknown as Parameters<typeof scheduled>[0];
}

function batchOf(queueName: string, body: unknown) {
  const ack = vi.fn();
  const retry = vi.fn();
  const retryAll = vi.fn();
  const ackAll = vi.fn();
  const batch = {
    queue: queueName,
    messages: [{ id: '1', timestamp: new Date(0), attempts: 1, body, ack, retry }],
    retryAll,
    ackAll,
  } as unknown as Parameters<typeof queue>[0];
  return { batch, ack, retry, retryAll, ackAll };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetWriteFreezeCacheForTests();
  vi.mocked(getDb).mockClear();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('cron in a write freeze', () => {
  it('skips a queue-less job and logs it, with no database work', async () => {
    await scheduled(
      controller(MODERATION_CRON),
      env({ TAXONOMY_KV: frozenKv() }),
      fakeExecutionContext(),
    );
    expect(getDb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"moderation" skipped'));
  });

  it('still sends a queue-backed job, which waits in the paused queue', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    await scheduled(
      controller(ALGOLIA_SYNC_CRON),
      env({ TAXONOMY_KV: frozenKv(), ALGOLIA_SYNC_QUEUE: { send } as never }),
      fakeExecutionContext(),
    );
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job: 'sync', trigger: 'cron' }));
    expect(getDb).not.toHaveBeenCalled();
  });

  it('skips the inline fallback when a refused send would run the job', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn().mockRejectedValue(new Error('Queue is overloaded'));
      const run = scheduled(
        controller(ALGOLIA_SYNC_CRON),
        env({ TAXONOMY_KV: frozenKv(), ALGOLIA_SYNC_QUEUE: { send } as never }),
        fakeExecutionContext(),
      );
      await vi.runAllTimersAsync();
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(getDb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"sync" skipped'));
  });

  it('skips both search-ingest jobs when their batched send fails', async () => {
    const sendBatch = vi.fn().mockRejectedValue(new Error('down'));
    await scheduled(
      controller(SEARCH_INGEST_CRON),
      env({ TAXONOMY_KV: frozenKv(), RECONCILE_QUEUE: { sendBatch } as never }),
      fakeExecutionContext(),
    );
    expect(getDb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"search_ingest" skipped'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"search_console_pages" skipped'));
  });

  it('runs the inline job as before when the tier is not frozen', async () => {
    const kv = { get: vi.fn(async () => null) } as unknown as KVNamespace;
    // The mocked getDb throws, so the inline run fails. Reaching it is the point.
    await Promise.resolve(
      scheduled(controller(MODERATION_CRON), env({ TAXONOMY_KV: kv }), fakeExecutionContext()),
    ).catch(() => undefined);
    expect(getDb).toHaveBeenCalled();
  });
});

describe('queue consumer in a write freeze', () => {
  it.each([
    ['a scheduled-job queue', 'aeci-stats-staging', { job: 'stats', trigger: 'cron' }],
    ['the page-view queue', 'aeci-page-view-ingest-staging', { kind: 'view' }],
    ['the ownership-sync queue', 'aeci-ownership-sync-staging', { productId: 'p' }],
    ['the legal-notice queue', 'aeci-legal-notice-staging', { versionId: 'v' }],
    ['the link-check queue', 'aeci-link-check-staging', { url: 'https://x' }],
  ])(
    'retries every message on %s after the flag delay and runs nothing',
    async (_l, name, body) => {
      const { batch, ack, retry, retryAll, ackAll } = batchOf(name, body);
      await queue(batch, env({ TAXONOMY_KV: frozenKv() }), fakeExecutionContext());
      expect(retryAll).toHaveBeenCalledWith({ delaySeconds: 600 });
      expect(ack).not.toHaveBeenCalled();
      expect(ackAll).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      expect(getDb).not.toHaveBeenCalled();
    },
  );

  it('consumes as before when the tier is not frozen', async () => {
    const kv = { get: vi.fn(async () => null) } as unknown as KVNamespace;
    const { batch, retryAll, retry } = batchOf('aeci-stats-staging', {
      job: 'stats',
      trigger: 'cron',
    });
    await queue(batch, env({ TAXONOMY_KV: kv }), fakeExecutionContext());
    expect(retryAll).not.toHaveBeenCalled();
    // The mocked getDb throws, so the job fails and the consumer retries that one message.
    expect(getDb).toHaveBeenCalled();
    expect(retry).toHaveBeenCalled();
  });
});
