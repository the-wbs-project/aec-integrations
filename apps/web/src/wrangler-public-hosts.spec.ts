/**
 * AECI-2424 — each deployed SSR tier answers only on its custom domain.
 *
 * A workers.dev host or a per-version preview URL would skip the zone's WAF and
 * response headers. Both are switched off in every deployed env, and this file
 * holds that. The root block is local dev and is never deployed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const RAW = readFileSync(join(__dirname, '..', 'wrangler.jsonc'), 'utf8');

type Block = { workers_dev?: boolean; preview_urls?: boolean; routes?: unknown[] };

function parseWrangler(): { env: Record<string, Block> } {
  const stripped = RAW.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(stripped) as ReturnType<typeof parseWrangler>;
}

describe('SSR Worker public hosts (AECI-2424)', () => {
  const config = parseWrangler();

  it.each(['staging', 'demo', 'production'])('%s answers only on its custom domain', (name) => {
    const block = config.env[name];
    expect(block?.workers_dev).toBe(false);
    expect(block?.preview_urls).toBe(false);
    expect(block?.routes?.length).toBeGreaterThan(0);
  });
});
