/**
 * AECI-2053 — the cache-purge consumer's retry budget and dead-letter queue.
 *
 * A purge that hits Cloudflare's purge rate limit needs delayed retries to wait it out,
 * and one that still fails needs somewhere to land other than the floor. The consumer
 * sets the delay per message; the wrangler block sets how many retries and where the
 * message goes after them. A dead-letter queue nobody created fails the deploy after
 * merge, so every deployed tier must create its DLQ in the same step as the main queue.
 * The PR suite runs no `wrangler deploy`, so this file is the gate.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');
const RAW = readFileSync(join(ROOT, 'apps', 'web', 'wrangler.jsonc'), 'utf8');
const readWorkflow = (name: string): string =>
  readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');

type Consumer = {
  queue: string;
  max_batch_size?: number;
  max_retries?: number;
  max_concurrency?: number;
  dead_letter_queue?: string;
};

/** Strips comments and trailing commas, as `browser-evidence-enabled.spec.ts` does. */
const config = JSON.parse(
  RAW.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as { env: Record<string, { queues?: { consumers?: Consumer[] } }> };

const TIERS = [
  { env: 'staging', workflow: 'deploy.yml' },
  { env: 'demo', workflow: 'promote-to-demo.yml' },
  { env: 'production', workflow: 'promote-to-prod.yml' },
] as const;

describe('AECI-2053: aeci-cache-purge consumer', () => {
  for (const { env, workflow } of TIERS) {
    const consumer = config.env[env]?.queues?.consumers?.find(
      (c) => c.queue === `aeci-cache-purge-${env}`,
    );

    it(`${env}: one message at a time, 5 retries, then the tier's dead-letter queue`, () => {
      expect(consumer).toEqual({
        queue: `aeci-cache-purge-${env}`,
        max_batch_size: 1,
        max_retries: 5,
        max_concurrency: 1,
        dead_letter_queue: `aeci-cache-purge-dlq-${env}`,
      });
    });

    it(`${env}: ${workflow} creates the main queue and its dead-letter queue`, () => {
      const text = readWorkflow(workflow);
      expect(text).toMatch(new RegExp(`create_queue aeci-cache-purge-${env}\\n`));
      expect(text).toContain(`create_queue aeci-cache-purge-dlq-${env}\n`);
    });
  }
});
