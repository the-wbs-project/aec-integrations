/**
 * AECI-1060 — the link-check queue is bound in EVERY wrangler block, its consumer
 * matches the code's retry budget and sends exhausted messages to a dead-letter queue,
 * every deployed tier creates both queues, and only production turns the check on.
 *
 * Queue bindings are not inherited into a named env, and the PR suite runs no
 * `wrangler deploy`. A block without the producer would check every URL inside the
 * cron's own invocation, which the queue exists to avoid.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isLinkCheckQueue, LINK_CHECK_MAX_RETRIES } from './lib/outbound-links';

const RAW = readFileSync(join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
const WORKFLOWS = join(__dirname, '..', '..', '..', '.github', 'workflows');
const readWorkflow = (name: string): string => readFileSync(join(WORKFLOWS, name), 'utf8');

type QueueBlock = {
  producers?: { queue: string; binding: string }[];
  consumers?: Record<string, unknown>[];
};
type Block = { queues?: QueueBlock; vars?: Record<string, string> };

/** Whole-line comments and trailing commas only, as `wrangler-ratelimits.spec.ts`. */
const config = JSON.parse(
  RAW.split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as Block & { env: Record<string, Block> };

const BLOCKS = [
  { label: 'base (local dev)', env: 'local', block: config as Block },
  ...(['staging', 'demo', 'production'] as const).map((env) => ({
    label: env,
    env,
    block: config.env[env] as Block,
  })),
];

describe('AECI-1060: LINK_CHECK_QUEUE in every wrangler block', () => {
  it.each(BLOCKS)('$label binds the producer', ({ env, block }) => {
    const queue = `aeci-link-check-${env}`;
    expect(block.queues?.producers).toContainEqual({ queue, binding: 'LINK_CHECK_QUEUE' });
    expect(isLinkCheckQueue(queue)).toBe(true);
  });

  it.each(BLOCKS)('$label consumes it with the code retry budget and a DLQ', ({ env, block }) => {
    const queue = `aeci-link-check-${env}`;
    const dlq = `aeci-link-check-dlq-${env}`;
    expect(block.queues?.consumers?.find((c) => c['queue'] === queue)).toEqual({
      queue,
      max_batch_size: 1,
      max_retries: LINK_CHECK_MAX_RETRIES,
      max_concurrency: 2,
      dead_letter_queue: dlq,
    });
    expect(isLinkCheckQueue(dlq)).toBe(false);
    expect(block.queues?.consumers?.find((c) => c['queue'] === dlq)).toBeUndefined();
  });

  it.each(BLOCKS)(
    '$label turns the check on only in production (ruled 2026-12-07)',
    ({ env, block }) => {
      expect(block.vars?.['LINK_CHECK_ENABLED']).toBe(env === 'production' ? 'true' : 'false');
    },
  );
});

describe('AECI-1060: every deployed tier creates both queues', () => {
  it.each([
    ['deploy.yml', 'staging'],
    ['promote-to-demo.yml', 'demo'],
    ['promote-to-prod.yml', 'production'],
  ])('%s creates the %s queues', (file, env) => {
    const wf = readWorkflow(file);
    expect(wf).toContain(`create_queue aeci-link-check-${env}\n`);
    expect(wf).toContain(`create_queue aeci-link-check-dlq-${env}\n`);
  });
});
