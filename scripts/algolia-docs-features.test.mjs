/**
 * Tests for `scripts/algolia/docs-features.mjs` (AECI-2661): the docs search push follows
 * the tier's switch. Runs under `node --test` from root `pnpm test:scripts`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { docsFeaturesFor } from './algolia/docs-features.mjs';

const config = (value) => `{
  // A comment line.
  "vars": { "MY_STACK_ENABLED": "true" },
  "env": {
    /* A block comment. */
    "staging": { "vars": { "MY_STACK_ENABLED": ${JSON.stringify(value)}, }, },
    "production": { "vars": {} },
  },
}`;

describe('docsFeaturesFor', () => {
  it('turns My stack on only for the exact string "true"', () => {
    assert.deepEqual(docsFeaturesFor('staging', config('true')), ['my-stack']);
    for (const value of ['false', 'TRUE', '1', '']) {
      assert.deepEqual(docsFeaturesFor('staging', config(value)), []);
    }
  });

  it('throws when the tier does not set the var, and never falls back to the top level', () => {
    assert.throws(() => docsFeaturesFor('production', config('true')), /MY_STACK_ENABLED/);
    assert.throws(() => docsFeaturesFor('nowhere', config('true')), /MY_STACK_ENABLED/);
  });

  it('reads both pushed tiers from the real config', () => {
    const real = readFileSync(new URL('../apps/web/wrangler.jsonc', import.meta.url), 'utf8');
    for (const env of ['staging', 'production']) {
      assert.ok(Array.isArray(docsFeaturesFor(env, real)));
    }
  });
});
