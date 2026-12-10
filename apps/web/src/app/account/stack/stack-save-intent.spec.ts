/**
 * AECI-2508: the signed-out "Add to my stack" intent. One product, 30 minutes, taken once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  STACK_SAVE_INTENT_KEY,
  STACK_SAVE_INTENT_TTL_MS,
  recordStackSaveIntent,
  takeStackSaveIntent,
} from './stack-save-intent';

const P1 = 'product-1';
const P2 = 'product-2';
const NOW = 1_800_000_000_000;

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

describe('stack save intent (AECI-2508)', () => {
  beforeEach(() => vi.stubGlobal('localStorage', fakeStorage()));
  afterEach(() => vi.unstubAllGlobals());

  it('is taken once, for the product it names', () => {
    recordStackSaveIntent(P1, NOW);
    expect(takeStackSaveIntent(P1, NOW + 1000)).toBe(true);
    expect(takeStackSaveIntent(P1, NOW + 2000)).toBe(false);
  });

  it('is removed, and never fires, when another product reads it', () => {
    recordStackSaveIntent(P1, NOW);
    expect(takeStackSaveIntent(P2, NOW)).toBe(false);
    expect(localStorage.getItem(STACK_SAVE_INTENT_KEY)).toBeNull();
    expect(takeStackSaveIntent(P1, NOW)).toBe(false);
  });

  it('expires after 30 minutes', () => {
    recordStackSaveIntent(P1, NOW);
    expect(takeStackSaveIntent(P1, NOW + STACK_SAVE_INTENT_TTL_MS)).toBe(false);
    recordStackSaveIntent(P1, NOW);
    expect(takeStackSaveIntent(P1, NOW + STACK_SAVE_INTENT_TTL_MS - 1)).toBe(true);
  });

  it('a newer press replaces the older one', () => {
    recordStackSaveIntent(P1, NOW);
    recordStackSaveIntent(P2, NOW);
    expect(takeStackSaveIntent(P2, NOW)).toBe(true);
  });

  it('ignores a malformed value or a time well in the future', () => {
    localStorage.setItem(STACK_SAVE_INTENT_KEY, '{not json');
    expect(takeStackSaveIntent(P1, NOW)).toBe(false);
    recordStackSaveIntent(P1, NOW + 10 * 60 * 1000);
    expect(takeStackSaveIntent(P1, NOW)).toBe(false);
  });

  it('holds only the product id and the time', () => {
    recordStackSaveIntent(P1, NOW);
    expect(JSON.parse(localStorage.getItem(STACK_SAVE_INTENT_KEY)!)).toEqual({
      productId: P1,
      at: NOW,
    });
  });

  it('answers false when storage is blocked', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => recordStackSaveIntent(P1, NOW)).not.toThrow();
    expect(takeStackSaveIntent(P1, NOW)).toBe(false);
  });
});
