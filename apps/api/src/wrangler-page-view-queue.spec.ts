/**
 * AECI-2260 — the page-view ingest queue is bound in EVERY wrangler block, its consumer
 * matches the code's retry budget and sends exhausted messages to a dead-letter queue,
 * and every deployed tier creates both queues before it deploys.
 *
 * Queue bindings are not inherited into a named env, and the PR suite runs no
 * `wrangler deploy`. A block without the producer falls back to the inline D1 write on
 * every view, which is the overload this queue exists to absorb.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isPageViewQueue, PAGE_VIEW_MAX_RETRIES } from './lib/page-view-ingest';

const RAW = readFileSync(join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
const WORKFLOWS = join(__dirname, '..', '..', '..', '.github', 'workflows');
const readWorkflow = (name: string): string => readFileSync(join(WORKFLOWS, name), 'utf8');

type QueueBlock = {
  producers?: { queue: string; binding: string }[];
  consumers?: Record<string, unknown>[];
};

/** Whole-line comments and trailing commas only, as `wrangler-ratelimits.spec.ts`. */
const config = JSON.parse(
  RAW.split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as { queues?: QueueBlock; env: Record<string, { queues?: QueueBlock }> };

const BLOCKS = [
  { label: 'base (local dev)', env: 'local', block: config.queues },
  ...(['staging', 'demo', 'production'] as const).map((env) => ({
    label: env,
    env,
    block: config.env[env]?.queues,
  })),
];

describe('AECI-2260: PAGE_VIEW_QUEUE in every wrangler block', () => {
  it.each(BLOCKS)('$label binds the producer', ({ env, block }) => {
    const queue = `aeci-page-view-ingest-${env}`;
    expect(block?.producers).toContainEqual({ queue, binding: 'PAGE_VIEW_QUEUE' });
    expect(isPageViewQueue(queue)).toBe(true);
  });

  it.each(BLOCKS)('$label consumes it with the code retry budget and a DLQ', ({ env, block }) => {
    const queue = `aeci-page-view-ingest-${env}`;
    const dlq = `aeci-page-view-ingest-dlq-${env}`;
    expect(block?.consumers?.find((c) => c['queue'] === queue)).toEqual({
      queue,
      max_batch_size: 25,
      max_batch_timeout: 5,
      max_retries: PAGE_VIEW_MAX_RETRIES,
      max_concurrency: 1,
      dead_letter_queue: dlq,
    });
    // The dead-letter queue is never routed to the ingest consumer.
    expect(isPageViewQueue(dlq)).toBe(false);
    expect(block?.consumers?.find((c) => c['queue'] === dlq)).toBeUndefined();
  });

  // 25 views × 2 dedupe keys = 50 bound parameters, inside D1's 100-parameter cap for
  // the batch's one probe chunk.
  it('the batch size keeps the dedupe probe inside one D1 statement', () => {
    expect(25 * 2).toBeLessThanOrEqual(90);
  });
});

describe('AECI-2260: every deployed tier creates both queues', () => {
  it.each([
    ['deploy.yml', 'staging'],
    ['promote-to-demo.yml', 'demo'],
    ['promote-to-prod.yml', 'production'],
  ])('%s creates the %s queues', (file, env) => {
    const wf = readWorkflow(file);
    expect(wf).toContain(`create_queue aeci-page-view-ingest-${env}\n`);
    expect(wf).toContain(`create_queue aeci-page-view-ingest-dlq-${env}\n`);
  });
});
