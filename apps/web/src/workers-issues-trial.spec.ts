/**
 * AECI-1172 — Cloudflare Workers Issues runs on staging only, for a two-week trial.
 *
 * Issues is Cloudflare's built-in error grouping, switched on by
 * `observability.issues.enabled`. The trial measures whether it catches errors PostHog
 * misses. ADR 0024 keeps PostHog the only alerting plane, so the trial is read-only and
 * stays off the tiers real visitors reach. A deploy applies each block as written, so this
 * test pins the key: on in the staging block of both Workers, absent from local dev, demo
 * and production. Ending the trial means deleting the key and this test together.
 * `docs/OBSERVABILITY.md` §"Not a pipe: Workers Issues trial on staging".
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

type Observability = { issues?: { enabled?: unknown } };
type Block = { observability?: Observability };
type Wrangler = Block & { env: Record<string, Block> };

/** Whole-line and block comments and trailing commas, as `my-stack-enabled.spec.ts`. */
function parseWrangler(path: string): Wrangler {
  const stripped = readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(stripped) as Wrangler;
}

const WORKERS = {
  web: parseWrangler(join(__dirname, '..', 'wrangler.jsonc')),
  api: parseWrangler(join(__dirname, '..', '..', 'api', 'wrangler.jsonc')),
};

const CASES = (['web', 'api'] as const).flatMap((worker) =>
  (['root', 'demo', 'production'] as const).map((tier) => [worker, tier] as const),
);

describe('Workers Issues trial is staging-only (AECI-1172)', () => {
  it.each(['web', 'api'] as const)('%s: issues is enabled in the staging block', (worker) => {
    expect(WORKERS[worker].env['staging']?.observability?.issues?.enabled).toBe(true);
  });

  it.each(CASES)('%s: the %s block carries no issues key', (worker, tier) => {
    const config = WORKERS[worker];
    const block = tier === 'root' ? config : config.env[tier];
    expect(block?.observability).toBeDefined();
    expect(block?.observability?.issues).toBeUndefined();
  });
});
