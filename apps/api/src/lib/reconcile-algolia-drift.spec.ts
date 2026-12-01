import { describe, expect, it } from 'vitest';

import { resolveTarget } from '../../scripts/reconcile-algolia-drift';

// AECI-2023: the operator CLI reaches every deployed tier, demo included.
describe('reconcile-algolia-drift resolveTarget', () => {
  it.each([
    ['staging', 'aeci-app-staging'],
    ['demo', 'aeci-app-demo'],
    ['production', 'aeci-app-production'],
  ] as const)('maps --env %s to its own D1 and Algolia env', (env, db) => {
    expect(resolveTarget(['--env', env])).toEqual({
      label: env,
      db,
      flags: ['--env', env, '--remote'],
      remote: true,
      algoliaEnv: env,
    });
  });

  it('accepts the --env=demo form', () => {
    expect(resolveTarget(['--env=demo']).db).toBe('aeci-app-demo');
  });

  it('refuses an unknown env and names demo in the hint', () => {
    expect(() => resolveTarget(['--env', 'preview'])).toThrow(/staging\|demo\|production/);
  });

  it('keeps --local on the local D1', () => {
    expect(resolveTarget(['--local'])).toMatchObject({ db: 'aeci-app-preview', remote: false });
  });
});
