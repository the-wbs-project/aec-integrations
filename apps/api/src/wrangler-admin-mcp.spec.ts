import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * AECI-2574: `ADMIN_MCP_ENABLED` and the `OAUTH_KV` binding, per wrangler block. Vars and
 * bindings are not inherited across environments, so each block is pinned here.
 *
 * Chris ruled the server production-only on 2026-12-17. Production stays off until its
 * `aeci-admin-mcp-oauth` namespace exists. The change that binds it flips production to
 * "true" and edits this spec in the same commit. Staging and demo stay off and unbound.
 */
const raw = readFileSync(join(__dirname, '../wrangler.jsonc'), 'utf8');
type Block = {
  vars?: Record<string, string>;
  kv_namespaces?: { binding: string; id: string }[];
};
const config = JSON.parse(
  raw
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as Block & { env: Record<string, Block> };

const block = (name: string): Block | undefined => (name === 'root' ? config : config.env[name]);
const oauthKv = (name: string) => block(name)?.kv_namespaces?.find((k) => k.binding === 'OAUTH_KV');

const EXPECTED = {
  root: 'true',
  staging: 'false',
  demo: 'false',
  production: 'false',
} as const;

describe('ADMIN_MCP_ENABLED in every wrangler block', () => {
  it.each(Object.entries(EXPECTED))('is %s → "%s"', (name, value) => {
    expect(block(name)?.vars?.ADMIN_MCP_ENABLED).toBe(value);
  });

  it('binds OAUTH_KV wherever the server is on', () => {
    for (const name of Object.keys(EXPECTED)) {
      if (block(name)?.vars?.ADMIN_MCP_ENABLED === 'true') expect(oauthKv(name)).toBeDefined();
    }
  });

  it('never binds the OAuth store on staging or demo', () => {
    expect(oauthKv('staging')).toBeUndefined();
    expect(oauthKv('demo')).toBeUndefined();
  });

  it('has no other environment block that could miss it', () => {
    expect(Object.keys(config.env).sort()).toEqual(['demo', 'production', 'staging']);
  });
});
