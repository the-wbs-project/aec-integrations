import { describe, expect, it } from 'vitest';

import { isTransientPlatformError } from './transient-error';

describe('isTransientPlatformError', () => {
  it.each([
    'D1_ERROR: internal error; reference = e_fPYqxG_d55ffcfb596542fdb4412a263b57dd01',
    'D1_ERROR: D1 DB is overloaded. Requests queued for too long.',
    'Network connection lost.',
    'D1_ERROR: Durable Object storage caused object to be reset.',
    'D1_ERROR: Durable Object reset because its code was updated.',
  ])('matches %s', (message) => {
    expect(isTransientPlatformError(new Error(message))).toBe(true);
  });

  it('matches one link down the cause chain', () => {
    const error = new Error('D1_ERROR', { cause: new Error('Network connection lost.') });
    expect(isTransientPlatformError(error)).toBe(true);
  });

  it.each([
    'D1_ERROR: UNIQUE constraint failed: products.slug: SQLITE_CONSTRAINT',
    'D1_ERROR: no such table: audit_log: SQLITE_ERROR',
    'D1_ERROR: too many terms in compound SELECT',
    'D1_ERROR',
  ])('does not match %s', (message) => {
    expect(isTransientPlatformError(new Error(message))).toBe(false);
  });

  it('handles null, strings and a cyclic cause', () => {
    expect(isTransientPlatformError(null)).toBe(false);
    expect(isTransientPlatformError('Network connection lost')).toBe(true);
    const cyclic = new Error('outer') as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isTransientPlatformError(cyclic)).toBe(false);
  });
});
