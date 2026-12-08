/**
 * AECI-2424 — the API Worker has no public host.
 *
 * It is reached only through the SSR Worker's `API` service binding. A workers.dev
 * host or a per-version preview URL would be a public way in that skips the
 * zone's WAF. Both are switched off in every block, and this file holds that.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const raw = readFileSync(join(__dirname, '../wrangler.jsonc'), 'utf8');
type Block = { workers_dev?: boolean; preview_urls?: boolean; routes?: unknown };
const config = JSON.parse(
  raw
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as Block & { env: Record<string, Block> };

describe('API Worker public hosts (AECI-2424)', () => {
  it.each(['root', 'staging', 'demo', 'production'])('%s has no public host', (name) => {
    const block = name === 'root' ? config : config.env[name];
    expect(block?.workers_dev).toBe(false);
    expect(block?.preview_urls).toBe(false);
    expect(block?.routes).toBeUndefined();
  });
});
