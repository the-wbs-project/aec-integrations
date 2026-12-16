/**
 * AECI-2474 — `MY_STACK_ENABLED` is the same on both Workers, tier by tier.
 *
 * The API Worker answers `404` on every stack route while its copy is off. The SSR
 * Worker reads its own copy to 404 `/account/stack`, to leave out the `aec-stack-*`
 * hosts and to tell the browser not to ask. If the two disagree on a tier, the site
 * either shows a feature whose API is gone or hides a feature the API serves. So the
 * value lives in two files, and this test makes them one source of truth: every block
 * of `apps/web/wrangler.jsonc` must equal the same block of `apps/api/wrangler.jsonc`.
 * `apps/api/src/lib/my-stack.spec.ts` pins the API values themselves.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

type Vars = Record<string, unknown>;
type Wrangler = { vars?: Vars; env: Record<string, { vars?: Vars }> };

/** Whole-line and block comments and trailing commas, as `browser-evidence-enabled.spec.ts`. */
function parseWrangler(path: string): Wrangler {
  const stripped = readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(stripped) as Wrangler;
}

const web = parseWrangler(join(__dirname, '..', 'wrangler.jsonc'));
const api = parseWrangler(join(__dirname, '..', '..', 'api', 'wrangler.jsonc'));

const TIERS = ['staging', 'demo', 'production'] as const;

describe('MY_STACK_ENABLED matches across the two Workers (AECI-2474)', () => {
  it('both files have the same named envs, because vars are not inherited', () => {
    expect(Object.keys(web.env).sort()).toEqual([...TIERS].sort());
    expect(Object.keys(api.env).sort()).toEqual([...TIERS].sort());
  });

  it('local (the top-level block) matches, and is declared', () => {
    expect(web.vars?.['MY_STACK_ENABLED']).toBeTypeOf('string');
    expect(web.vars?.['MY_STACK_ENABLED']).toBe(api.vars?.['MY_STACK_ENABLED']);
  });

  it.each(TIERS)('%s matches, and is declared', (tier) => {
    const value = web.env[tier]?.vars?.['MY_STACK_ENABLED'];
    expect(value).toBeTypeOf('string');
    expect(value).toBe(api.env[tier]?.vars?.['MY_STACK_ENABLED']);
  });
});
