import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LAST_SIGN_IN_METHOD_KEY,
  readLastSignInMethod,
  writeLastSignInMethod,
} from './last-sign-in-method';

describe('last sign-in method (AECI-2251 / AECI-2252)', () => {
  // The unit lane runs in Node, which has no `localStorage`. A Map-backed stand-in.
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reads nothing on a first visit', () => {
    expect(readLastSignInMethod()).toBeNull();
  });

  it.each(['google', 'microsoft', 'linkedin', 'email'] as const)('round-trips %s', (method) => {
    writeLastSignInMethod(method);
    expect(localStorage.getItem(LAST_SIGN_IN_METHOD_KEY)).toBe(method);
    expect(readLastSignInMethod()).toBe(method);
  });

  it('swallows a storage that throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => writeLastSignInMethod('microsoft')).not.toThrow();
    expect(readLastSignInMethod()).toBeNull();
  });

  it.each(['azure', 'linkedin_oidc', 'magic_link', 'Google', '', '<script>'])(
    'rejects the stored value %j',
    (raw) => {
      localStorage.setItem(LAST_SIGN_IN_METHOD_KEY, raw);
      expect(readLastSignInMethod()).toBeNull();
    },
  );
});
