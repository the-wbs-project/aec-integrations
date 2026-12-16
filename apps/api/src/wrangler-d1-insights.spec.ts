/**
 * AECI-2264 — the weekly D1 query-cost report reads the database named by
 * `D1_INSIGHTS_DATABASE_ID`. Vars are not inherited into a named env, so each deployed
 * block declares it, and it must be that block's own `DB` binding. A copy-paste of the
 * production id into staging would report production's cost under the staging project.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const RAW = readFileSync(join(__dirname, '..', 'wrangler.jsonc'), 'utf8');

type Block = {
  vars?: Record<string, string>;
  d1_databases?: { binding: string; database_id: string }[];
};

/** Whole-line comments and trailing commas only, as `wrangler-ratelimits.spec.ts`. */
const config = JSON.parse(
  RAW.split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as Block & { account_id: string; env: Record<string, Block> };

describe('wrangler.jsonc — D1 insights ids (AECI-2264)', () => {
  it.each(['staging', 'demo', 'production'])('%s reads its own DB binding', (env) => {
    const block = config.env[env]!;
    const db = block.d1_databases?.find((d) => d.binding === 'DB');
    expect(db?.database_id).toBeTruthy();
    expect(block.vars?.D1_INSIGHTS_DATABASE_ID).toBe(db?.database_id);
    expect(block.vars?.CF_ACCOUNT_ID).toBe(config.account_id);
  });

  it('local dev declares neither, so the report skips there', () => {
    expect(config.vars?.D1_INSIGHTS_DATABASE_ID).toBeUndefined();
    expect(config.vars?.CF_ACCOUNT_ID).toBeUndefined();
  });
});
