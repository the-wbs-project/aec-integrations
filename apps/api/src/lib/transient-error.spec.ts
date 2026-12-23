import { describe, expect, it } from 'vitest';

import { isTransientPlatformError } from './transient-error';

describe('isTransientPlatformError', () => {
  it.each([
    'Network connection lost.',
    'Durable Object reset because its code was updated.',
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'timeout exceeded when trying to connect',
  ])('matches %s', (message) => {
    expect(isTransientPlatformError(new Error(message))).toBe(true);
  });

  it.each(['08006', '08001', '57P01', '57P03', '53300', 'ECONNRESET', 'ECONNREFUSED'])(
    'matches the code %s',
    (code) => {
      expect(isTransientPlatformError(Object.assign(new Error('x'), { code }))).toBe(true);
    },
  );

  it('matches one link down the cause chain', () => {
    const error = new Error('Failed query', {
      cause: Object.assign(new Error('terminating connection'), { code: '57P01' }),
    });
    expect(isTransientPlatformError(error)).toBe(true);
  });

  it.each(['23505', '42601', '40001', 'AE001'])('does not match the SQLSTATE %s', (code) => {
    expect(isTransientPlatformError(Object.assign(new Error('x'), { code }))).toBe(false);
  });

  it('handles null, strings and a cyclic cause', () => {
    expect(isTransientPlatformError(null)).toBe(false);
    expect(isTransientPlatformError('Network connection lost')).toBe(true);
    const cyclic = new Error('outer') as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isTransientPlatformError(cyclic)).toBe(false);
  });
});
